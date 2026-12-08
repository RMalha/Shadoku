import ShadokuSite from "./ShadokuSite";

// www.shadoku.net is the game's front door since 2026-12-08 (ShadokuSite.jsx): Home, Play, About, Contact and the legal pages; the game
// and its accounts live in the app (app.shadoku.net and Google Play). The old in-site game (ShadokuApp.jsx, with the sign-in hooks of
// ./auth.js) is kept for the standalone bundle (src/bundle.py); auth.js stays for the app, which imports it.
export default function App() {
  return <ShadokuSite />;
}
