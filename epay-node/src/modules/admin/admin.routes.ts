import { Router } from "express";
import { requireRole } from "../../common/middleware/auth";
import usersRoutes from "./users.routes";
import walletsRoutes from "./wallets.routes";
import transactionsRoutes from "./transactions.routes";
import ticketsRoutes from "./tickets.routes";
import superRoutes from "./super.routes";
import liquidityRoutes from "./liquidity.routes";
import maintenanceRoutes from "./maintenance.routes";
import developerRoutes from "./developer.routes";
import cardFeesRoutes from "./cardfees.routes";

const router = Router();

router.use("/super", superRoutes);
router.use("/maintenance", maintenanceRoutes);
router.use("/developer", developerRoutes);
router.use("/virtual-cards/fees", cardFeesRoutes);
router.use("/users", usersRoutes);
router.use("/wallets", walletsRoutes);
router.use("/transactions", transactionsRoutes);
router.use("/tickets", ticketsRoutes);
router.use("/liquidity", liquidityRoutes);

export default router;
