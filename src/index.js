import "dotenv/config";
import express from "express";
import cors from "cors";
import "./db.js"; // ensures schema is created on boot

import { authRouter } from "./routes/auth.js";
import { businessRouter } from "./routes/business.js";
import { agentsRouter } from "./routes/agents.js";
import { costingRouter } from "./routes/costing.js";
import { walletRouter } from "./routes/wallet.js";
import { embedRouter } from "./routes/embed.js";
import { reportsRouter } from "./routes/reports.js";

const app = express();

app.use(cors({ origin: process.env.FRONTEND_URL || "http://localhost:5173" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true })); // JazzCash/PayPak post form-encoded callbacks

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.use("/api/auth", authRouter);
app.use("/api/businesses", businessRouter);
app.use("/api/agents", agentsRouter);
app.use("/api/costing", costingRouter);
app.use("/api/wallet", walletRouter);
app.use("/api/embed", embedRouter);
app.use("/api/reports", reportsRouter);

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const port = process.env.PORT || 4000;
if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running on ${PORT}`));
}
module.exports = app;
