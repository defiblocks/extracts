'use client';

import { useState, useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/routing';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';

type EntityType = 'BUSINESS' | 'INDIVIDUAL';

export default function RegisterPage() {
  const t = useTranslations('auth');
  const router = useRouter();
  const { data: session, status } = useSession();

  useEffect(() => {
    if (status === 'authenticated' && session) {
      router.push('/dashboard');
    }
  }, [status, session, router]);

  // Step 1 = chooser, Step 2 = minimal form
  const [step, setStep] = useState<1 | 2>(1);
  const [entityType, setEntityType] = useState<EntityType | null>(null);

  const [formData, setFormData] = useState({
    email: '',
    password: '',
    confirmPassword: '',
    businessName: '',
    firstName: '',
    lastName: '',
    country: '',
  });
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [passwordErrors, setPasswordErrors] = useState<string[]>([]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
    if (name === 'password') validatePassword(value);
  };

  const validatePassword = (password: string) => {
    const errors: string[] = [];
    if (password.length < 8) errors.push('At least 8 characters');
    if (!/[A-Z]/.test(password)) errors.push('One uppercase letter');
    if (!/[a-z]/.test(password)) errors.push('One lowercase letter');
    if (!/[0-9]/.test(password)) errors.push('One number');
    setPasswordErrors(errors);
  };

  if (status === 'loading') {
    return (
      <Card variant="elevated">
        <CardContent className="flex items-center justify-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div>
        </CardContent>
      </Card>
    );
  }

  if (status === 'authenticated') return null;

  const handleEntitySelect = (type: EntityType) => {
    setEntityType(type);
    setStep(2);
  };

  const handleBack = () => {
    setStep(1);
    setError('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError('');

    if (formData.password !== formData.confirmPassword) {
      setError('Passwords do not match');
      setIsLoading(false);
      return;
    }

    if (passwordErrors.length > 0) {
      setError('Please fix password requirements');
      setIsLoading(false);
      return;
    }

    try {
      // Branch payload by entity type. businessName for BUSINESS,
      // firstName+lastName for INDIVIDUAL (server derives businessName).
      const payload =
        entityType === 'BUSINESS'
          ? {
              entityType,
              email: formData.email,
              password: formData.password,
              businessName: formData.businessName,
              country: formData.country,
            }
          : {
              entityType,
              email: formData.email,
              password: formData.password,
              firstName: formData.firstName,
              lastName: formData.lastName,
              country: formData.country,
            };

      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await response.json();

      if (!response.ok) {
        setError(data.error || 'Registration failed');
        return;
      }

      router.push('/verify-email?email=' + encodeURIComponent(formData.email));
    } catch {
      setError('An unexpected error occurred');
    } finally {
      setIsLoading(false);
    }
  };

  // ── Step 1: entity-type chooser ──────────────────────────────────────
  if (step === 1) {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center">{t('register')}</CardTitle>
          <CardDescription className="text-center">
            How would you like to register?
          </CardDescription>
        </CardHeader>

        <CardContent>
          <div className="space-y-3">
            <button
              type="button"
              onClick={() => handleEntitySelect('BUSINESS')}
              className="w-full text-left p-5 border-2 border-gray-light rounded-lg hover:border-black focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition"
            >
              <div className="flex items-start gap-3">
                <div className="flex-shrink-0 mt-1">
                  <svg className="w-6 h-6 text-black" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
                  </svg>
                </div>
                <div>
                  <div className="font-medium text-base text-black">Register as a Business</div>
                  <div className="text-sm text-gray mt-0.5">
                    LLC, JSC, sole proprietorship, or other registered legal entity.
                  </div>
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleEntitySelect('INDIVIDUAL')}
              className="w-full text-left p-5 border-2 border-gray-light rounded-lg hover:border-black focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition"
            >
              <div className="flex items-start gap-3">
                <div className="flex-shrink-0 mt-1">
                  <svg className="w-6 h-6 text-black" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                  </svg>
                </div>
                <div>
                  <div className="font-medium text-base text-black">Register as an Individual</div>
                  <div className="text-sm text-gray mt-0.5">
                    Personal account — freelancer, contractor, or sole trader without a registered company.
                  </div>
                </div>
              </div>
            </button>
          </div>
        </CardContent>

        <CardFooter className="justify-center">
          <p className="text-sm text-gray">
            {t('hasAccount')}{' '}
            <Link href="/login" className="text-black font-medium hover:underline">
              {t('login')}
            </Link>
          </p>
        </CardFooter>
      </Card>
    );
  }

  // ── Step 2: minimal form (path-specific) ─────────────────────────────
  return (
    <Card variant="elevated">
      <CardHeader>
        <CardTitle className="text-2xl font-serif text-center">{t('register')}</CardTitle>
        <CardDescription className="text-center">
          {entityType === 'BUSINESS' ? 'Create your business account' : 'Create your individual account'}
        </CardDescription>
      </CardHeader>

      <CardContent>
        {error && (
          <div className="mb-4 p-3 bg-red-50 text-red-700 rounded-lg text-sm">{error}</div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {entityType === 'BUSINESS' ? (
            <Input
              label="Business Name"
              name="businessName"
              type="text"
              value={formData.businessName}
              onChange={handleChange}
              placeholder="Your Company Name"
              required
            />
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <Input
                label="First Name"
                name="firstName"
                type="text"
                value={formData.firstName}
                onChange={handleChange}
                placeholder="First name"
                required
              />
              <Input
                label="Last Name"
                name="lastName"
                type="text"
                value={formData.lastName}
                onChange={handleChange}
                placeholder="Last name"
                required
              />
            </div>
          )}

          <Input
            label={t('email')}
            name="email"
            type="email"
            value={formData.email}
            onChange={handleChange}
            placeholder={entityType === 'BUSINESS' ? 'you@company.com' : 'you@example.com'}
            required
            autoComplete="email"
          />

          <div>
            <label className="block text-sm font-medium text-gray-dark mb-1.5">Country</label>
            <select
              name="country"
              value={formData.country}
              onChange={handleChange}
              required
              className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
            >
              <option value="">Select country</option>
              <option value="GE">Georgia</option>
              <option value="US">United States</option>
              <option value="GB">United Kingdom</option>
              <option value="DE">Germany</option>
              <option value="FR">France</option>
              <option value="NL">Netherlands</option>
              <option value="CH">Switzerland</option>
              <option value="AE">United Arab Emirates</option>
              <option value="SG">Singapore</option>
              <option value="OTHER">Other</option>
            </select>
          </div>

          <div>
            <Input
              label={t('password')}
              name="password"
              type="password"
              value={formData.password}
              onChange={handleChange}
              placeholder="Create a strong password"
              required
              autoComplete="new-password"
            />
            {formData.password && passwordErrors.length > 0 && (
              <div className="mt-2 text-sm text-gray">
                <p className="font-medium mb-1">Password must include:</p>
                <ul className="space-y-1">
                  {passwordErrors.map((err) => (
                    <li key={err} className="flex items-center gap-2 text-warning">
                      <span className="w-1.5 h-1.5 rounded-full bg-warning" />
                      {err}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <Input
            label={t('confirmPassword')}
            name="confirmPassword"
            type="password"
            value={formData.confirmPassword}
            onChange={handleChange}
            placeholder="Confirm your password"
            required
            autoComplete="new-password"
            error={
              formData.confirmPassword && formData.password !== formData.confirmPassword
                ? 'Passwords do not match'
                : undefined
            }
          />

          <div className="flex gap-3">
            <Button type="button" variant="outline" onClick={handleBack} className="flex-1">
              Back
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="flex-1"
              isLoading={isLoading}
              disabled={passwordErrors.length > 0 || !formData.country}
            >
              {t('register')}
            </Button>
          </div>
        </form>

        <p className="mt-4 text-xs text-gray text-center">
          By registering, you agree to our{' '}
          <Link href="/terms" className="underline">Terms of Service</Link>{' '}
          and{' '}
          <Link href="/privacy" className="underline">Privacy Policy</Link>.
        </p>
      </CardContent>

      <CardFooter className="justify-center">
        <p className="text-sm text-gray">
          {t('hasAccount')}{' '}
          <Link href="/login" className="text-black font-medium hover:underline">
            {t('login')}
          </Link>
        </p>
      </CardFooter>
    </Card>
  );
}
