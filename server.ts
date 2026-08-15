// Vercel detects this root entry point as a raw Node.js application.
// The application itself remains in server.mjs so local `npm start` and
// production execute exactly the same request handler.
import "./server.mjs";
