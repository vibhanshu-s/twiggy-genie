import "./env.js";
import express from "express";
import { api } from "./routes.js";

const app = express();
app.set("trust proxy", 1); // req.ip comes from the hosting proxy, which the rate limits rely on
app.disable("x-powered-by");
app.use(express.static("public"));
app.get("/", (_req, res) => res.redirect("/index.html")); // Vercel serves public/ itself, except for "/"
app.use(api);
export default app;

if (!process.env.VERCEL && !process.env.VITEST) {
  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, () => console.log(`Twiggy on http://localhost:${port}  (MCP: /mcp, Genie: /)`));
}
