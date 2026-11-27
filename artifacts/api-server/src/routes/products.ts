import { Router } from "express";
import { db } from "@workspace/db";
import { productsTable, farmersTable, categoriesTable } from "@workspace/db";
import { eq, and, ilike } from "drizzle-orm";
import { z } from "zod";
import { requireAuth } from "../middlewares/requireAuth";
import { authorizeFarm, productWriteScope, requireFarmWriter } from "../middlewares/requireFarmWriter";
import { isOrderHistoryConflict } from "../lib/catalog-deletion";
import { hydrateShopifyProducts } from "../lib/shopify-commerce";

const router = Router();

function formatProduct(p: {
  id: number; name: string; description: string | null; price: string; unit: string;
  imageUrl: string | null; farmerId: number; categoryId: number; inStock: boolean;
  featured: boolean; createdAt: Date;
  farmerName?: string | null; farmerLocation?: string | null;
  categoryName?: string | null;
}) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    price: parseFloat(p.price),
    unit: p.unit,
    imageUrl: p.imageUrl,
    farmerId: p.farmerId,
    farmerName: p.farmerName ?? null,
    farmerLocation: p.farmerLocation ?? null,
    categoryId: p.categoryId,
    categoryName: p.categoryName ?? null,
    inStock: p.inStock,
    featured: p.featured,
    createdAt: p.createdAt.toISOString(),
  };
}

async function getProductsWithJoins(filters: {
  categoryId?: number | null;
  farmerId?: number | null;
  search?: string | null;
  featuredOnly?: boolean;
}) {
  const rows = await db
    .select({
      id: productsTable.id,
      name: productsTable.name,
      description: productsTable.description,
      price: productsTable.price,
      unit: productsTable.unit,
      imageUrl: productsTable.imageUrl,
      farmerId: productsTable.farmerId,
      farmerName: farmersTable.name,
      farmerLocation: farmersTable.location,
      categoryId: productsTable.categoryId,
      categoryName: categoriesTable.name,
      inStock: productsTable.inStock,
      featured: productsTable.featured,
      createdAt: productsTable.createdAt,
    })
    .from(productsTable)
    .leftJoin(farmersTable, eq(productsTable.farmerId, farmersTable.id))
    .leftJoin(categoriesTable, eq(productsTable.categoryId, categoriesTable.id))
    .where(
      and(
        filters.categoryId != null ? eq(productsTable.categoryId, filters.categoryId) : undefined,
        filters.farmerId != null ? eq(productsTable.farmerId, filters.farmerId) : undefined,
        filters.featuredOnly ? eq(productsTable.featured, true) : undefined,
      )
    )
    .orderBy(productsTable.createdAt);
  return rows;
}

router.get("/products/featured", async (req, res): Promise<void> => {
  const rows = await getProductsWithJoins({ featuredOnly: true });
  try {
    res.json((await hydrateShopifyProducts(rows)).map(formatProduct));
  } catch {
    res.status(503).json({ error: "Shopify catalog is temporarily unavailable." });
  }
});

router.get("/products", async (req, res): Promise<void> => {
  const categoryId = req.query.categoryId ? Number(req.query.categoryId) : null;
  const farmerId = req.query.farmerId ? Number(req.query.farmerId) : null;
  const search = req.query.search ? String(req.query.search) : null;
  const rows = await getProductsWithJoins({ categoryId, farmerId, search });
  try {
    const products = await hydrateShopifyProducts(rows);
    res.json(products.filter(p => !search || p.name.toLowerCase().includes(search.toLowerCase())).map(formatProduct));
  } catch {
    res.status(503).json({ error: "Shopify catalog is temporarily unavailable." });
  }
});

router.post("/products", requireAuth, requireFarmWriter, async (req, res): Promise<void> => {
  const schema = z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    price: z.number().positive(),
    unit: z.string().min(1),
    imageUrl: z.string().optional(),
    farmerId: z.number().int().positive().safe(),
    categoryId: z.number().int(),
    inStock: z.boolean().optional(),
    featured: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  if (!await authorizeFarm(req, res, parsed.data.farmerId)) return;
  const [product] = await db.insert(productsTable).values({
    ...parsed.data,
    price: String(parsed.data.price),
  }).returning();
  const rows = await getProductsWithJoins({ farmerId: null, categoryId: null });
  const full = rows.find(r => r.id === product.id);
  res.status(201).json(formatProduct(full ?? { ...product, farmerName: null, farmerLocation: null, categoryName: null }));
});

router.get("/products/:id", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const rows = await db
    .select({
      id: productsTable.id,
      name: productsTable.name,
      description: productsTable.description,
      price: productsTable.price,
      unit: productsTable.unit,
      imageUrl: productsTable.imageUrl,
      farmerId: productsTable.farmerId,
      farmerName: farmersTable.name,
      farmerLocation: farmersTable.location,
      categoryId: productsTable.categoryId,
      categoryName: categoriesTable.name,
      inStock: productsTable.inStock,
      featured: productsTable.featured,
      createdAt: productsTable.createdAt,
    })
    .from(productsTable)
    .leftJoin(farmersTable, eq(productsTable.farmerId, farmersTable.id))
    .leftJoin(categoriesTable, eq(productsTable.categoryId, categoriesTable.id))
    .where(eq(productsTable.id, id));
  if (!rows[0]) {
    res.status(404).json({ error: "Product not found" });
    return;
  }
  try {
    const [product] = await hydrateShopifyProducts(rows);
    if (!product) {
      res.status(404).json({ error: "Product is not available in the Shopify catalog." });
      return;
    }
    res.json(formatProduct(product));
  } catch {
    res.status(503).json({ error: "Shopify catalog is temporarily unavailable." });
  }
});

router.patch("/products/:id", requireAuth, requireFarmWriter, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid product ID" });
    return;
  }
  const [existing] = await db.select().from(productsTable).where(eq(productsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Product not found" });
    return;
  }
  if (!await authorizeFarm(req, res, existing.farmerId)) return;
  const schema = z.object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    price: z.number().positive().optional(),
    unit: z.string().optional(),
    imageUrl: z.string().optional(),
    categoryId: z.number().int().optional(),
    inStock: z.boolean().optional(),
    featured: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || Object.keys(parsed.data).length === 0) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  const updateData: Record<string, unknown> = { ...parsed.data };
  if (parsed.data.price !== undefined) updateData.price = String(parsed.data.price);
  const [product] = await db.update(productsTable).set(updateData)
    .where(and(eq(productsTable.id, id), productWriteScope(req))).returning();
  if (!product) {
    res.status(404).json({ error: "Product not found" });
    return;
  }
  const rows = await db
    .select({
      id: productsTable.id,
      name: productsTable.name,
      description: productsTable.description,
      price: productsTable.price,
      unit: productsTable.unit,
      imageUrl: productsTable.imageUrl,
      farmerId: productsTable.farmerId,
      farmerName: farmersTable.name,
      farmerLocation: farmersTable.location,
      categoryId: productsTable.categoryId,
      categoryName: categoriesTable.name,
      inStock: productsTable.inStock,
      featured: productsTable.featured,
      createdAt: productsTable.createdAt,
    })
    .from(productsTable)
    .leftJoin(farmersTable, eq(productsTable.farmerId, farmersTable.id))
    .leftJoin(categoriesTable, eq(productsTable.categoryId, categoriesTable.id))
    .where(eq(productsTable.id, id));
  res.json(formatProduct(rows[0]));
});

router.delete("/products/:id", requireAuth, requireFarmWriter, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid product ID" });
    return;
  }
  const [existing] = await db.select().from(productsTable).where(eq(productsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Product not found" });
    return;
  }
  if (!await authorizeFarm(req, res, existing.farmerId)) return;
  try {
    const [product] = await db.delete(productsTable)
      .where(and(eq(productsTable.id, id), productWriteScope(req))).returning();
    if (!product) {
      res.status(404).json({ error: "Product not found" });
      return;
    }
  } catch (error) {
    if (!isOrderHistoryConflict(error)) throw error;
    res.status(409).json({
      error: "This listing has order history and cannot be deleted. Keep it and mark it out of stock using PATCH /api/products/" + id + " with inStock: false.",
    });
    return;
  }
  res.status(204).send();
});

export default router;
