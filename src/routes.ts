import { Router } from "express";
import { identifyController } from "./identityController";

const router = Router();

router.post("/identify", identifyController);

export default router;