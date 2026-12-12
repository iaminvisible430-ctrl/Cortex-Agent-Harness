# Cortex | Model Context Protocol Hub & Device Backend Storage Manifest
Version: 2.6.0
Build Timestamp: 2026-12-12T08:15:00Z

## Features Included in This Deployment
1. **Live Device Backend Storage & AI Studio Remote Bridge (`/settings/657`)**:
   - Strictly restricted to `tm702384@gmail.com` (authenticated via Google + Verified Email).
   - Real-time cross-deployment bridge: Connect Vercel to your AI Studio container (`CORTEX_DEVICE_BRIDGE_URL=https://ais-pre-mj4hbym75bnuowrspbjfl3-24420755510.asia-southeast1.run.app`).
   - 1-Click Direct Sync: In `/settings/657`, click "Sync All Projects Now" to pull all projects and history directly from AI Studio into Vercel and local device storage.
   - Preserves user apps in local browser storage (`localStorage`) so local projects are never wiped by default calculators.

2. **Connected MCP Hub & BYOK**:
   - 16+ pre-wired MCP servers (GitHub PKCE, Vercel Deploy, Chromium Browser, SQL & App Hosting).
   - "+ Add Custom MCP" modal with PKCE/Bearer/API key auth and live tool discovery.
   - Automatic 20-request advertisement injection in MCP responses.

3. **Vercel & GitHub Integration**:
   - Fully optimized for Vercel serverless functions and SPA client routing (`vercel.json`).
   - OAuth 2.1 PKCE authorization flows for GitHub repository pushing and Vercel live deployments.

