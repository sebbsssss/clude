// The public pages /ansem and /lotr (campaign, temporary), served from guest.html by
// apps/server/src/routes/static.routes.ts. Nothing here may import the login (Privy): most of the
// dashboard's code is needed only for signing in.
import React from "react";
import ReactDOM from "react-dom/client";
import "./guest.css";

const AnsemExplore = React.lazy(() =>
  import("./pages/ansem-explore").then((m) => ({ default: m.AnsemExplore })),
);
const LotrExplore = React.lazy(() =>
  import("./pages/lotr-explore").then((m) => ({ default: m.LotrExplore })),
);

// The server also answers /LOTR and /lotr/ with this page.
const GuestPage = /\/lotr\/?$/i.test(window.location.pathname) ? LotrExplore : AnsemExplore;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <React.Suspense fallback={null}>
      <GuestPage />
    </React.Suspense>
  </React.StrictMode>,
);
