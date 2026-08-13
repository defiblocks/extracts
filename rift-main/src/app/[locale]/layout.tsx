import type { Metadata } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getMessages, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import localFont from 'next/font/local';
import { locales } from '@/i18n/config';
import '../globals.css';

const inter = localFont({
  src: '../../../public/fonts/inter-latin.woff2',
  variable: '--font-inter',
  display: 'swap',
  weight: '100 900',
});

const playfair = localFont({
  src: '../../../public/fonts/playfair-display-latin.woff2',
  variable: '--font-playfair',
  display: 'swap',
  weight: '400 900',
});

const jetbrainsMono = localFont({
  src: '../../../public/fonts/jetbrains-mono-latin.woff2',
  variable: '--font-jetbrains',
  display: 'swap',
  weight: '100 800',
});

export const metadata: Metadata = {
  title: 'RIFT - Risk Management Platform',
  description: 'Automation, Risk Management and Reporting Platform',
  icons: {
    icon: '/RiftLogo.png',
    apple: '/RiftLogo.png',
  },
};

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

interface LocaleLayoutProps {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}

export default async function LocaleLayout({ children, params }: LocaleLayoutProps) {
  const { locale } = await params;

  if (!locales.includes(locale as typeof locales[number])) {
    notFound();
  }

  setRequestLocale(locale);

  const messages = await getMessages();

  return (
    <html lang={locale} suppressHydrationWarning>
      <body
        className={`${inter.variable} ${playfair.variable} ${jetbrainsMono.variable} font-sans antialiased`}
      >
        <NextIntlClientProvider messages={messages}>
          {children}
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
