'use client';

import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Link } from '@/i18n/routing';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Mail } from 'lucide-react';

export default function VerifyEmailPage() {
  const searchParams = useSearchParams();
  const email = searchParams.get('email');

  const [isLoading, setIsLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleResendVerification = async () => {
    if (!email) {
      setError('Email address is missing. Please try registering again.');
      return;
    }

    setIsLoading(true);
    setMessage(null);
    setError(null);

    try {
      const response = await fetch('/api/auth/resend-verification', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email }),
      });

      const data = await response.json();

      if (!response.ok) {
        setError(data.error || 'Failed to resend verification email');
      } else {
        setMessage(data.message || 'Verification email sent!');
      }
    } catch {
      setError('An error occurred. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Card variant="elevated">
      <CardHeader>
        <div className="flex justify-center mb-4">
          <div className="w-16 h-16 bg-primary/20 rounded-full flex items-center justify-center">
            <Mail className="w-8 h-8 text-primary-dark" />
          </div>
        </div>
        <CardTitle className="text-2xl font-serif text-center">
          Check Your Email
        </CardTitle>
        <CardDescription className="text-center">
          We&apos;ve sent a verification link to
          {email && (
            <span className="block font-medium text-black mt-1">{email}</span>
          )}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="bg-gray-light rounded-lg p-4 text-sm text-gray-dark">
          <p className="mb-2">
            Click the link in the email to verify your account. The link will
            expire in 24 hours.
          </p>
          <p>
            If you don&apos;t see the email, check your spam folder.
          </p>
        </div>

        {message && (
          <div className="bg-green-50 border border-green-200 rounded-lg p-4 text-sm text-green-800">
            {message}
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-200 rounded-lg p-4 text-sm text-red-800">
            {error}
          </div>
        )}

        <div className="text-center space-y-3">
          <p className="text-sm text-gray">
            Already verified?
          </p>
          <Link href="/login">
            <Button variant="primary" className="w-full">
              Go to Login
            </Button>
          </Link>
        </div>

        <div className="text-center pt-4 border-t border-gray-light">
          <p className="text-sm text-gray">
            Didn&apos;t receive the email?{' '}
            <button
              onClick={handleResendVerification}
              disabled={isLoading || !email}
              className="text-black font-medium hover:underline disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isLoading ? 'Sending...' : 'Resend verification email'}
            </button>
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
