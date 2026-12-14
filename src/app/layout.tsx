import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "G&T Bills", template: "%s · G&T Bills" },
  description: "Supplier invoices read, checked and sent to Reckon for G&T Chickens",
  icons: { icon: "/favicon-64.png", apple: "/apple-touch-icon.png" },
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "G&T Bills", statusBarStyle: "black-translucent" },
};

export const viewport: Viewport = {
  themeColor: "#050506",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en-AU" suppressHydrationWarning>
      <head>
        {/* paint in the look this device last chose, before anything shows */}
        <script dangerouslySetInnerHTML={{ __html: `try{if(localStorage.getItem("gt-theme")==="light")document.documentElement.dataset.theme="light"}catch(e){}` }} />
      </head>
      <body className="min-h-dvh antialiased">{children}</body>
    </html>
  );
}
