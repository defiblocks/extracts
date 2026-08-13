import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // pdfkit loads font .afm files at runtime — must be externalized so Next.js doesn't bundle it
  serverExternalPackages: ['pdfkit'],
  // Ensure the bundled DejaVu Sans TTFs (used by terms-pdf.ts to render
  // Unicode glyphs PDFKit's built-in Helvetica can't produce) are
  // included in the standalone production output. Next.js's static
  // tracer can't detect runtime `path.join(process.cwd(), ...)` reads,
  // so we list the files explicitly here.
  outputFileTracingIncludes: {
    '/api/rift-admin/merchants/**': ['./src/lib/fonts/*.ttf'],
  },
};

export default withNextIntl(nextConfig);
