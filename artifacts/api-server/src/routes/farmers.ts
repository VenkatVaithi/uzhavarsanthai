import { Router } from "express";
import { db } from "@workspace/db";
import { farmersTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { requireAuth } from "../middlewares/requireAuth";
import { authorizeFarm, farmWriteScope, requireFarmWriter } from "../middlewares/requireFarmWriter";
import { isOrderHistoryConflict } from "../lib/catalog-deletion";

const router = Router();

router.get("/farmers", async (req, res): Promise<void> => {
  const farmers = await db.select().from(farmersTable).orderBy(farmersTable.createdAt);
  res.json(farmers.map(f => ({
    id: f.id,
    name: f.name,
    bio: f.bio,
    location: f.location,
    imageUrl: f.imageUrl,
    createdAt: f.createdAt.toISOString(),
  })));
});

router.get("/farmers/me", requireAuth, async (req, res): Promise<void> => {
  res.set("Cache-Control", "private, no-store");
  const [farmer] = await db.select().from(farmersTable)
    .where(eq(farmersTable.userId, req.dbUser!.id)).limit(1);
  res.json(farmer ? {
    id: farmer.id,
    name: farmer.name,
    bio: farmer.bio,
    location: farmer.location,
    imageUrl: farmer.imageUrl,
    createdAt: farmer.createdAt.toISOString(),
  } : null);
});

router.post("/farmers", requireAuth, async (req, res): Promise<void> => {
  const schema = z.object({
    name: z.string().min(1),
    bio: z.string().optional(),
    location: z.string().min(1),
    imageUrl: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  const [farmer] = await db.insert(farmersTable)
    .values({ ...parsed.data, userId: req.dbUser!.id })
    .onConflictDoNothing({ target: farmersTable.userId }).returning();
  if (!farmer) {
    res.status(409).json({ error: "This account already has a farm" });
    return;
  }
  res.status(201).json({
    id: farmer.id,
    name: farmer.name,
    bio: farmer.bio,
    location: farmer.location,
    imageUrl: farmer.imageUrl,
    createdAt: farmer.createdAt.toISOString(),
  });
});

router.get("/farmers/:id", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const [farmer] = await db.select().from(farmersTable).where(eq(farmersTable.id, id));
  if (!farmer) {
    res.status(404).json({ error: "Farmer not found" });
    return;
  }
  res.json({
    id: farmer.id,
    name: farmer.name,
    bio: farmer.bio,
    location: farmer.location,
    imageUrl: farmer.imageUrl,
    createdAt: farmer.createdAt.toISOString(),
  });
});

router.patch("/farmers/:id", requireAuth, requireFarmWriter, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid farmer ID" });
    return;
  }
  if (!await authorizeFarm(req, res, id)) return;
  const schema = z.object({
    name: z.string().min(1).optional(),
    bio: z.string().optional(),
    location: z.string().optional(),
    imageUrl: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || Object.keys(parsed.data).length === 0) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  const [farmer] = await db.update(farmersTable).set(parsed.data)
    .where(and(eq(farmersTable.id, id), farmWriteScope(req))).returning();
  if (!farmer) {
    res.status(404).json({ error: "Farmer not found" });
    return;
  }
  res.json({
    id: farmer.id,
    name: farmer.name,
    bio: farmer.bio,
    location: farmer.location,
    imageUrl: farmer.imageUrl,
    createdAt: farmer.createdAt.toISOString(),
  });
});

router.delete("/farmers/:id", requireAuth, requireFarmWriter, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid farmer ID" });
    return;
  }
  if (!await authorizeFarm(req, res, id)) return;
  try {
    const [farmer] = await db.delete(farmersTable)
      .where(and(eq(farmersTable.id, id), farmWriteScope(req))).returning();
    if (!farmer) {
      res.status(404).json({ error: "Farmer not found" });
      return;
    }
  } catch (error) {
    if (!isOrderHistoryConflict(error)) throw error;
    res.status(409).json({
      error: "This farm has listings with order history and cannot be deleted. Keep the farm and mark its listings out of stock using PATCH /api/products/{id} with inStock: false.",
    });
    return;
  }
  res.status(204).send();
});

export default router;
