import type { Metadata, Viewport } from "next";
import {
  Geist,
  Geist_Mono,
  Jost,
  Lato,
  Marcellus,
  Noto_Serif_SC,
} from "next/font/google";
import { Suspense } from "react";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";
import BrandStyle from "./components/brand/BrandStyle";
import BrandFontFace from "./components/brand/BrandFontFace";
import BrandChrome from "./components/brand/BrandChrome";
import NavBar from "./components/NavBar";
import ChecklistDock from "@/app/components/ChecklistDock";
import Providers from "./providers";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { THEME_COOKIE } from "@/lib/brand/theme";
import { getSessionUser } from "@/lib/auth";
import { toAuthMe } from "@/lib/auth/me";

// Pre-hydration theme script: reads the brand-theme cookie and stamps
// data-theme on <html> before first paint, so brand surfaces render in the
// chosen mode with no flash — WITHOUT a server-side cookies() read (which
// would force every route to render dynamically). Unset/"system" leaves the
// attribute off so prefers-color-scheme decides. Mirrors resolveThemeAttr.
const themeScript = `(function(){try{var m=document.cookie.match(/(?:^|; )${THEME_COOKIE}=([^;]*)/);var v=m?decodeURIComponent(m[1]):null;if(v==="light"||v==="dark"){document.documentElement.dataset.theme=v;}}catch(e){}})();`;

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Brand fonts — neutral next/font variable names (avoids colliding with the
// --font-brand-* custom properties, which `@theme` in globals.css owns and
// references via `var(--font-marcellus)` etc. with a literal fallback).
const marcellus = Marcellus({
  variable: "--font-marcellus",
  subsets: ["latin"],
  weight: "400",
});

const lato = Lato({
  variable: "--font-lato",
  subsets: ["latin"],
  weight: ["400", "700"],
});

const jost = Jost({
  variable: "--font-jost",
  subsets: ["latin"],
  weight: "500",
});

const notoSerifSC = Noto_Serif_SC({
  variable: "--font-noto-serif-sc",
  subsets: ["latin"],
  weight: "400",
});

export const metadata: Metadata = {
  title: "TPB Internal",
  description: "Internal operations, production and finance for Terrier Point Brewing",
};

// viewport-fit=cover is what makes env(safe-area-inset-bottom) report a real
// number on notched phones, which the mobile bottom nav (and the space the
// content pane reserves for it) both add on top of the bar's own height.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

// Resolving the session here is what lets NavBar render the same nav on the
// server as on the client's first render. It costs no extra round trip — every
// section layout below already calls getSessionUser, and that is memoized per
// request — but it does opt the whole tree into dynamic rendering. Only "/",
// /login, /auth/* and /_not-found were still static, and none of them show a
// populated nav, so nothing meaningful was being prerendered.
export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const initialAuth = toAuthMe(await getSessionUser());

  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} ${marcellus.variable} ${lato.variable} ${jost.variable} ${notoSerifSC.variable} h-full antialiased`}
      // themeScript stamps data-theme here before hydration, and the server
      // deliberately can't know it (reading the cookie would force every route
      // dynamic). That's a one-attribute difference React must be told to
      // expect — it only suppresses <html>'s own attributes, not the tree below.
      suppressHydrationWarning
    >
      {/* h-dvh + overflow-hidden caps body to the viewport so the content
          pane below is the one true scroll container (its own overflow-y-auto
          then actually engages) instead of the whole document scrolling —
          which is what let position:sticky headers silently no-op before.
          dvh, not vh: on mobile Safari 100vh is the *large* viewport, so with
          the URL bar showing the pane's last stretch — including the space it
          reserves for the bottom nav — fell below the screen with no way to
          scroll to it. */}
      <body className="h-dvh overflow-hidden flex flex-row bg-canvas">
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <BrandStyle />
        <BrandFontFace />
        {/* When the "brand skin" setting is on, overrides ops --color-* with the
            brand palette app-wide; renders nothing when off (zinc/amber default). */}
        <BrandChrome />
        <Providers initialAuth={initialAuth}>
          <Suspense>
            <NavBar />
          </Suspense>
          {/* The bottom padding is the mobile nav's own footprint — bar height
              plus whatever the home indicator takes — so the last row of any
              page can still be scrolled clear of it. */}
          <div id="app-pane" className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden pt-11 md:pt-0 short:pt-0 pb-[var(--mobile-nav-space)] md:pb-0">
            {children}
          </div>
          {/* The owner's checklist, one click away on every screen. */}
          <Suspense>
            <ChecklistDock />
          </Suspense>
        </Providers>
        <SpeedInsights />
        <Analytics />
      </body>
    </html>
  );
}
