import Image from 'next/image';
import Link from 'next/link';
import { setRequestLocale } from 'next-intl/server';

interface HomePageProps {
  params: Promise<{ locale: string }>;
}

export default async function HomePage({ params }: HomePageProps) {
  const { locale } = await params;
  setRequestLocale(locale);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-gray-light">
      <main className="flex flex-col items-center gap-8 p-8">
        <Image
          src="/logos/logo-colored.png"
          alt="RIFT Logo"
          width={180}
          height={60}
          priority
        />
        <h1 className="font-serif text-4xl font-bold text-black">
          Welcome to RIFT
        </h1>
        <p className="max-w-md text-center text-lg text-gray-600">
          Automation, Risk Management and Reporting Platform
        </p>
        <div className="flex gap-4">
          <Link
            href="/login"
            className="btn-outline"
          >
            Log In
          </Link>
          <Link
            href="/register"
            className="btn-primary"
          >
            Register
          </Link>
        </div>
      </main>
    </div>
  );
}
