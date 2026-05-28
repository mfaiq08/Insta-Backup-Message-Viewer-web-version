# Instagram Chat Viewer Web

Browser-based Instagram backup message viewer converted from the Electron app. It parses files locally in the browser and is ready to deploy on Vercel.

## Features

- Upload an Instagram export `.zip`, or select `.json` message files with media files.
- Parses `message_*.json` files in the browser with `JSZip`.
- No Electron, `fs`, Node filesystem access, or server-side parsing.
- Supports text messages, timestamps, reactions, photos, videos, and voice notes.
- Virtualized message rendering for large conversations.
- Deployable as a standard Next.js app on Vercel.

## Run Locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Build

```bash
npm run build
npm start
```

## Deploy To Vercel

1. Push the `web` folder to a Git repository, or set it as the Vercel project root.
2. Import the project in Vercel.
3. Use the defaults:
   - Framework Preset: `Next.js`
   - Build Command: `npm run build`
   - Output Directory: `.next`
4. Deploy.

All parsing happens on the client, so user backups are not uploaded to a server by this app.

## Notes

- For best media support, upload the full Instagram export ZIP. JSON-only uploads can show messages but cannot display media unless the matching media files are selected too.
- Very large ZIP files are limited by browser memory, not Vercel. Use a modern desktop browser for multi-GB exports.
