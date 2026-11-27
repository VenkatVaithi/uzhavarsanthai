import { Router, type IRouter } from "express";
import healthRouter from "./health";
import farmersRouter from "./farmers";
import categoriesRouter from "./categories";
import productsRouter from "./products";
import ordersRouter from "./orders";
import marketRouter from "./market";
import commerceRouter from "./commerce";

const router: IRouter = Router();

router.use(healthRouter);
router.use(farmersRouter);
router.use(categoriesRouter);
router.use(commerceRouter);
router.use(productsRouter);
router.use(ordersRouter);
router.use(marketRouter);

export default router;
