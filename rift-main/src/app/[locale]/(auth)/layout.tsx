import Image from 'next/image';
import { Link } from '@/i18n/routing';
import { SessionProvider } from 'next-auth/react';

interface AuthLayoutProps {
  children: React.ReactNode;
}

export default function AuthLayout({ children }: AuthLayoutProps) {
  return (
    <SessionProvider>
    <div className="min-h-screen flex flex-col bg-gray-light">
      {/* Header */}
      <header className="p-6">
        <Link href="/" className="inline-block">
          <Image
            src="/logos/logo-colored.png"
            alt="RIFT"
            width={120}
            height={40}
            priority
          />
        </Link>
      </header>

      {/* Main content */}
      <main className="flex-1 flex items-center justify-center p-6">
        <div className="w-full max-w-md">
          {children}
        </div>
      </main>

      {/* Footer */}
      <footer className="p-6 text-center text-sm text-gray">
        <p>&copy; {new Date().getFullYear()} RIFT. All rights reserved.</p>
      </footer>
    </div>
    </SessionProvider>
  );
}
