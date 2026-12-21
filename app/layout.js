import "./globals.css";

export const metadata = {
  title: "UPI Screenshot Fraud Detector",
  description:
    "Check a payment / UPI screenshot for signs of editing or fabrication. Indicators only — always verify payment in your bank/UPI app.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
