/** @type {import('next').NextConfig} */
const nextConfig = {
  // Uploaded images are processed in memory only and never written to disk.
  experimental: {
    serverActions: {
      bodySizeLimit: "8mb",
    },
  },
};

export default nextConfig;
