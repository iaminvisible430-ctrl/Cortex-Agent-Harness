# Cortex | Model Context Protocol Hub & Device Backend Storage Manifest
Version: 2.5.0
Build Timestamp: 2026-12-12T06:30:00Z

## Features Included in This Deployment
1. **Live Device Backend Storage (`/settings/657`)**:
   - Strictly restricted to `tm702384@gmail.com` (authenticated via Google + Verified Email).
   - Turns any phone or computer into Cortex's live backend storage engine via real-time SSE relay.
   - Automatically stores all users' connected apps, chat sessions, MCP audit logs, and custom integrations in device IndexedDB and optional OS disk folders.
   - Includes real-time I/O stream, online/offline queue sync, and Screen Wake Lock ("Keep Awake").

2. **Connected MCP Hub & BYOK**:
   - 16+ pre-wired MCP servers (GitHub PKCE, Vercel Deploy, Chromium Browser, SQL & App Hosting).
   - "+ Add Custom MCP" modal with PKCE/Bearer/API key auth and live tool discovery.
   - Automatic 20-request advertisement injection in MCP responses.

3. **Vercel & GitHub Integration**:
   - Fully optimized for Vercel serverless functions and SPA client routing (`vercel.json`).
   - OAuth 2.1 PKCE authorization flows for GitHub repository pushing and Vercel live deployments.
