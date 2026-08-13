import type { Metadata } from 'next';
import { AdminShell } from '@/components/admin/admin-shell';
import '../globals.css';

export const metadata: Metadata = {
  title: 'RIFT Admin',
  robots: { index: false, follow: false },
  icons: {
    icon: '/RiftLogo.png',
    apple: '/RiftLogo.png',
  },
};

export default function AdminRootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="font-sans antialiased bg-gray-light text-black">
        <AdminShell>{children}</AdminShell>
      </body>
    </html>
  );
}
