# Private Plex → Stremio/Flimra Addon

This addon is designed for the exact use case where the client app cannot log into Plex.

Flow:

1. Open `/configure` in a browser.
2. Paste your Plex account token.
3. Discover owned/shared Plex servers.
4. Choose server + libraries.
5. Generate a private manifest URL.
6. Add that private manifest to Flimra/Stremio.

Important: keep `data/configs.json` private. It stores Plex access tokens.

## Start

```bash
npm install
npm start
```

Open:

```text
http://localhost:3000/configure
```

## Replit

Import/upload the project, run `npm install`, then `npm start`.

Use the generated HTTPS Replit URL.
