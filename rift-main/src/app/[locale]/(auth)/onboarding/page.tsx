'use client';

import { useState, useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';

type EntityType = 'BUSINESS' | 'INDIVIDUAL';

// Wizard step names — one per logical section. Order differs by entity
// type (INDIVIDUAL skips company-info). `entity` is the chooser shown
// only to OAuth users / unset accounts; `review` is the final summary.
//
// Note: there is no UBO step. Identomat KYB verifies one person (the
// legal representative we already collect in the `identity` step); UBOs
// beyond the legal rep are not verified by Identomat and collecting
// them in self-attested form was misleading — we treated it as AML
// compliance but couldn't actually check it. If multi-UBO verification
// ever ships (per-UBO Identomat KYC links), the step comes back.
type StepName = 'entity' | 'business' | 'identity' | 'commercial' | 'review';

const BUSINESS_STEPS: StepName[] = ['entity', 'business', 'identity', 'commercial', 'review'];
const INDIVIDUAL_STEPS: StepName[] = ['entity', 'identity', 'commercial', 'review'];
const stepsForEntity = (e: EntityType): StepName[] =>
  e === 'BUSINESS' ? BUSINESS_STEPS : INDIVIDUAL_STEPS;

interface OnboardingGetResponse {
  // Set by the server when the merchant has a verified custom domain
  // but is hitting rift.ge — client should navigate to the custom
  // domain before showing the form, otherwise POSTs will 403. When
  // present, all other fields may be absent (server returns early).
  domainRedirect?: string;
  type: 'owner' | 'member';
  email: string;
  completed: boolean;
  entityType?: EntityType;
  entityChosenAtRegister?: boolean;
  businessName?: string | null;
  country?: string | null;
  legalForm?: string | null;
  companyRegistrationNumber?: string | null;
  companyTin?: string | null;
  dateOfIncorporation?: string | null;
  registeredAddress?: string | null;
  industry?: string | null;
  website?: string | null;
  representativePosition?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  middleName?: string | null;
  dateOfBirth?: string | null;
  nationality?: string | null;
  countryOfResidence?: string | null;
  residentialAddress?: string | null;
  idType?: string | null;
  idNumber?: string | null;
  personalNumber?: string | null;
  phone?: string | null;
  expectedMonthlyVolume?: string | null;
  averageTicketSize?: string | null;
  sourceOfFunds?: string | null;
  name?: string;
  verificationLocked?: boolean;
}

const COUNTRIES = [
  { value: 'GE', label: 'Georgia' }, { value: 'US', label: 'United States' },
  { value: 'GB', label: 'United Kingdom' }, { value: 'DE', label: 'Germany' },
  { value: 'FR', label: 'France' }, { value: 'NL', label: 'Netherlands' },
  { value: 'CH', label: 'Switzerland' }, { value: 'AE', label: 'United Arab Emirates' },
  { value: 'SG', label: 'Singapore' }, { value: 'OTHER', label: 'Other' },
];
const INDUSTRIES = [
  'E-commerce', 'SaaS', 'Gaming', 'Financial Services', 'Digital Goods',
  'Marketplace', 'Travel & Hospitality', 'Professional Services', 'Education', 'Healthcare',
];
const LEGAL_FORMS = [
  { value: 'LLC', label: 'LLC (შპს)' },
  { value: 'JSC', label: 'Joint Stock Company (სს)' },
  { value: 'SOLE_PROPRIETORSHIP', label: 'Sole Proprietorship (ი/მ)' },
  { value: 'BRANCH', label: 'Branch / Subsidiary' },
  { value: 'OTHER', label: 'Other' },
];
const SOURCES_OF_FUNDS = [
  { value: 'business_revenue', label: 'Business revenue' },
  { value: 'salary', label: 'Salary / employment income' },
  { value: 'savings', label: 'Personal savings' },
  { value: 'investments', label: 'Investments' },
  { value: 'other', label: 'Other' },
];

// Section header — repeated visual element per sub-step.
function SectionHeader({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="border-b border-gray-light pb-2 mb-4">
      <h3 className="font-medium text-sm uppercase tracking-wide text-gray-dark">{title}</h3>
      {hint && <p className="text-xs text-gray mt-1">{hint}</p>}
    </div>
  );
}

export default function OnboardingPage() {
  const router = useRouter();
  const { status } = useSession();

  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [onboardingType, setOnboardingType] = useState<'owner' | 'member'>('owner');
  const [email, setEmail] = useState('');
  const [verificationLocked, setVerificationLocked] = useState(false);

  // Active wizard step. Starts at 'entity' (chooser). Skipped automatically
  // for credentials registrants since they picked at /register.
  const [step, setStep] = useState<StepName>('entity');
  const [entityType, setEntityType] = useState<EntityType>('BUSINESS');

  // ── Business fields ──
  const [businessName, setBusinessName] = useState('');
  const [legalForm, setLegalForm] = useState('LLC');
  const [companyRegistrationNumber, setCompanyRegistrationNumber] = useState('');
  const [companyTin, setCompanyTin] = useState('');
  const [dateOfIncorporation, setDateOfIncorporation] = useState('');
  const [registeredAddress, setRegisteredAddress] = useState('');
  const [industry, setIndustry] = useState('');
  const [customIndustry, setCustomIndustry] = useState('');
  const [website, setWebsite] = useState('');
  const [representativePosition, setRepresentativePosition] = useState('Director');

  // ── Identity (BUSINESS=representative, INDIVIDUAL=self) ──
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [middleName, setMiddleName] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [nationality, setNationality] = useState('');
  const [countryOfResidence, setCountryOfResidence] = useState('');
  const [residentialAddress, setResidentialAddress] = useState('');
  const [idType, setIdType] = useState<'id_card' | 'passport' | 'driver_license'>('id_card');
  const [idNumber, setIdNumber] = useState('');
  const [personalNumber, setPersonalNumber] = useState('');
  const [phone, setPhone] = useState('');

  // ── Country & commercial ──
  const [country, setCountry] = useState('');
  const [expectedMonthlyVolume, setExpectedMonthlyVolume] = useState('');
  const [averageTicketSize, setAverageTicketSize] = useState('');
  const [sourceOfFunds, setSourceOfFunds] = useState('business_revenue');

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push('/login');
      return;
    }
    if (status === 'authenticated') fetchOnboardingData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const fetchOnboardingData = async () => {
    try {
      const res = await fetch('/api/merchants/onboarding');
      if (!res.ok) throw new Error('Failed to load onboarding data');
      const data: OnboardingGetResponse = await res.json();

      // Custom-domain redirect: server tells us the merchant must do
      // onboarding on their verified custom domain. Hard-navigate so
      // the new origin can serve the form with its own cookie scope.
      if (data.domainRedirect) {
        window.location.href = data.domainRedirect;
        return;
      }

      if (data.completed && !data.verificationLocked) {
        router.push('/dashboard');
        return;
      }

      setOnboardingType(data.type);
      setEmail(data.email);
      setVerificationLocked(!!data.verificationLocked);

      if (data.type === 'member') {
        setFirstName(data.firstName || '');
        setLastName(data.lastName || '');
        setIdType((data.idType as 'id_card' | 'passport' | 'driver_license') || 'id_card');
        setIdNumber(data.idNumber || '');
        setIsLoading(false);
        return;
      }

      if (data.entityType) setEntityType(data.entityType);
      // Skip the entity-chooser screen whenever the entity type is
      // already committed for this merchant. Multiple signals so we
      // never accidentally show the chooser for an established
      // merchant returning to edit:
      //
      //   • entityChosenAtRegister  — credentials registrant OR
      //                               server says onboardedAt is set
      //   • businessName / firstName — fields populated from a prior
      //                                onboarding submit
      //
      // The only case where the chooser should still appear is a
      // brand-new OAuth user who has never touched /onboarding —
      // they need the one-time prompt to pick INDIVIDUAL if they
      // don't want the default BUSINESS schema.
      const entityCommitted =
        !!data.entityChosenAtRegister
        || !!data.businessName
        || !!data.firstName;
      if (data.entityType && entityCommitted) {
        setStep(data.entityType === 'INDIVIDUAL' ? 'identity' : 'business');
      }

      setBusinessName(data.businessName || '');
      setCountry(data.country || '');
      setLegalForm(data.legalForm || 'LLC');
      setCompanyRegistrationNumber(data.companyRegistrationNumber || '');
      setCompanyTin(data.companyTin || '');
      setDateOfIncorporation(data.dateOfIncorporation ? data.dateOfIncorporation.split('T')[0] : '');
      setRegisteredAddress(data.registeredAddress || '');
      if (data.industry && !INDUSTRIES.includes(data.industry)) {
        setIndustry('Other');
        setCustomIndustry(data.industry);
      } else {
        setIndustry(data.industry || '');
      }
      setWebsite(data.website || '');
      setRepresentativePosition(data.representativePosition || 'Director');

      setFirstName(data.firstName || '');
      setLastName(data.lastName || '');
      setMiddleName(data.middleName || '');
      setDateOfBirth(data.dateOfBirth ? data.dateOfBirth.split('T')[0] : '');
      setNationality(data.nationality || '');
      setCountryOfResidence(data.countryOfResidence || '');
      setResidentialAddress(data.residentialAddress || '');
      setIdType((data.idType as 'id_card' | 'passport' | 'driver_license') || 'id_card');
      setIdNumber(data.idNumber || '');
      setPersonalNumber(data.personalNumber || '');
      setPhone(data.phone || '');

      setExpectedMonthlyVolume(data.expectedMonthlyVolume?.toString() || '');
      setAverageTicketSize(data.averageTicketSize?.toString() || '');
      setSourceOfFunds(data.sourceOfFunds || 'business_revenue');
    } catch {
      setError('Failed to load account data. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const resolvedIndustry = industry === 'Other' ? customIndustry : industry;
  const stepList = stepsForEntity(entityType);
  const stepIndex = stepList.indexOf(step);

  // Per-step validation. Returns null if valid, error message if not. We
  // run this on Next-click so the user sees a clear reason rather than
  // an opaque server reject at the final step.
  const validateCurrentStep = (): string | null => {
    if (step === 'business') {
      if (!businessName.trim()) return 'Legal company name is required';
      if (!country) return 'Country of registration is required';
      if (!companyRegistrationNumber.trim()) return 'Registration number is required';
      if (!dateOfIncorporation) return 'Date of incorporation is required';
      if (!registeredAddress.trim()) return 'Registered address is required';
      if (!resolvedIndustry) return 'Industry is required';
    }
    if (step === 'identity') {
      if (!firstName.trim()) return 'First name is required';
      if (!lastName.trim()) return 'Last name is required';
      if (!dateOfBirth) return 'Date of birth is required';
      if (!nationality) return 'Nationality is required';
      if (!countryOfResidence) return 'Country of residence is required';
      if (!residentialAddress.trim()) return 'Residential address is required';
      if (!idNumber.trim()) return 'ID number is required';
      if (!phone.trim()) return 'Phone number is required';
      if (entityType === 'INDIVIDUAL' && !country) return 'Country is required';
    }
    if (step === 'commercial') {
      if (!expectedMonthlyVolume) return 'Expected monthly volume is required';
      if (!averageTicketSize) return 'Average ticket size is required';
      if (!/^\d+(\.\d{1,2})?$/.test(expectedMonthlyVolume))
        return 'Monthly volume must be a number with at most 2 decimal places';
      if (!/^\d+(\.\d{1,2})?$/.test(averageTicketSize))
        return 'Ticket size must be a number with at most 2 decimal places';
    }
    return null;
  };

  const goToStep = (s: StepName) => {
    setError('');
    setStep(s);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleNext = () => {
    const err = validateCurrentStep();
    if (err) { setError(err); return; }
    const next = stepList[stepIndex + 1];
    if (next) goToStep(next);
  };

  const handleBack = () => {
    const prev = stepList[stepIndex - 1];
    if (prev) goToStep(prev);
  };

  const handleEntitySelect = (e: EntityType) => {
    setEntityType(e);
    goToStep(e === 'BUSINESS' ? 'business' : 'identity');
  };

  // ── Member onboarding submission ──
  const handleMemberSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setError('');
    try {
      const res = await fetch('/api/merchants/onboarding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstName, lastName, idType, idNumber }),
      });
      const result = await res.json();
      if (!res.ok) { setError(result.error || 'Failed to complete onboarding'); return; }
      router.push('/dashboard');
    } catch {
      setError('An unexpected error occurred');
    } finally {
      setIsSubmitting(false);
    }
  };

  // ── Owner onboarding submission ──
  const handleOwnerSubmit = async () => {
    setIsSubmitting(true);
    setError('');

    const payload = {
      entityType,
      businessName: entityType === 'BUSINESS' ? businessName : `${firstName} ${lastName}`,
      legalForm: entityType === 'BUSINESS' ? legalForm : null,
      companyRegistrationNumber: entityType === 'BUSINESS' ? companyRegistrationNumber : null,
      companyTin: entityType === 'BUSINESS' ? companyTin : null,
      dateOfIncorporation: entityType === 'BUSINESS' ? dateOfIncorporation : null,
      registeredAddress: entityType === 'BUSINESS' ? registeredAddress : null,
      industry: entityType === 'BUSINESS' ? resolvedIndustry : null,
      website: entityType === 'BUSINESS' ? website : null,
      representativePosition: entityType === 'BUSINESS' ? representativePosition : null,
      firstName, lastName, middleName: middleName || null,
      dateOfBirth: dateOfBirth || null,
      nationality: nationality || null,
      countryOfResidence: countryOfResidence || null,
      residentialAddress: residentialAddress || null,
      idType, idNumber,
      personalNumber: personalNumber || null,
      phone: phone || null,
      country,
      expectedMonthlyVolume: expectedMonthlyVolume || null,
      averageTicketSize: averageTicketSize || null,
      sourceOfFunds,
      // UBOs intentionally not submitted — see step-list comment.
      // Server schema still accepts an optional ubos[] for backward compat
      // with any in-flight onboarding pages; we just don't send any.
      ubos: [],
    };

    try {
      const res = await fetch('/api/merchants/onboarding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await res.json();
      if (!res.ok) {
        if (result.details && Array.isArray(result.details)) {
          const messages = result.details.map((d: { message: string }) => d.message).join('. ');
          setError(messages);
        } else {
          setError(result.error || 'Failed to complete onboarding');
        }
        return;
      }
      router.push((result.redirectTo as string) || '/pending-approval');
    } catch {
      setError('An unexpected error occurred');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (status === 'loading' || isLoading) {
    return (
      <Card variant="elevated">
        <CardContent className="flex items-center justify-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black" />
        </CardContent>
      </Card>
    );
  }

  if (verificationLocked && onboardingType === 'owner') {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center">Verification In Review</CardTitle>
          <CardDescription className="text-center">
            Your profile is locked while our team reviews your submission.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray text-center mb-4">
            You will be notified by email once verification is complete. Until then, invoice creation is paused.
          </p>
          <Button onClick={() => router.push('/dashboard')} variant="primary" className="w-full">
            Back to Dashboard
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (onboardingType === 'member') {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center">Complete Your Profile</CardTitle>
          <CardDescription className="text-center">Please verify your identity to access the dashboard</CardDescription>
        </CardHeader>
        <CardContent>
          {error && <div className="mb-4 p-3 bg-red-50 text-red-700 rounded-lg text-sm">{error}</div>}
          <form onSubmit={handleMemberSubmit} className="space-y-4">
            <Input label="Email" type="email" value={email} disabled hint="Email cannot be changed" />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input label="First Name" value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
              <Input label="Last Name" value={lastName} onChange={(e) => setLastName(e.target.value)} required />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-dark mb-1.5">ID Type</label>
              <div className="flex gap-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" name="idType" value="id_card" checked={idType === 'id_card'} onChange={() => setIdType('id_card')} className="w-4 h-4" />
                  <span className="text-sm">ID Card</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" name="idType" value="passport" checked={idType === 'passport'} onChange={() => setIdType('passport')} className="w-4 h-4" />
                  <span className="text-sm">Passport</span>
                </label>
              </div>
            </div>
            <Input label={idType === 'passport' ? 'Passport Number' : 'ID Card Number'} value={idNumber} onChange={(e) => setIdNumber(e.target.value)} required />
            <Button type="submit" variant="primary" className="w-full" isLoading={isSubmitting} disabled={!firstName || !lastName || !idNumber}>
              Complete Setup
            </Button>
          </form>
        </CardContent>
      </Card>
    );
  }

  // ── Owner onboarding multi-step wizard ──
  // Breakout: position relative + left-1/2 + -translate-x-1/2 + w-screen
  // escapes the parent (auth) layout's max-w-md constraint so the form
  // gets enough horizontal room on desktop for the 2-column grids.
  // Inner div constrains to max-w-3xl so very wide screens stay readable.
  return (
    <div className="relative w-screen left-1/2 -translate-x-1/2 px-4 sm:px-6 lg:px-8 -mt-2">
      <div className="max-w-3xl mx-auto">
        <Card variant="elevated">
          <CardHeader>
            <CardTitle className="text-xl sm:text-2xl font-serif text-center">Complete Your Profile</CardTitle>
            <CardDescription className="text-center text-sm">
              {step === 'entity' && 'Choose how this account is set up'}
              {step === 'business' && 'Step 1 of ' + (stepList.length - 1) + ' — Business information'}
              {step === 'identity' && `Step ${stepIndex} of ${stepList.length - 1} — ${entityType === 'BUSINESS' ? 'Legal representative' : 'Personal details'}`}
              {step === 'commercial' && `Step ${stepIndex} of ${stepList.length - 1} — Commercial activity`}
              {step === 'review' && 'Review and submit'}
            </CardDescription>
            {/* Progress dots (skip the chooser step in the count) */}
            {step !== 'entity' && (
              <div className="flex justify-center gap-1.5 mt-3">
                {stepList.slice(1).map((s, i) => {
                  const targetIdx = i + 1;
                  const active = targetIdx <= stepIndex;
                  return (
                    <div
                      key={s}
                      className={`h-1.5 rounded-full transition-all ${
                        active ? 'w-6 bg-black' : 'w-1.5 bg-gray-light'
                      }`}
                    />
                  );
                })}
              </div>
            )}
          </CardHeader>

          <CardContent className="px-4 sm:px-6">
            {error && (
              <div className="mb-4 p-3 bg-red-50 text-red-700 rounded-lg text-sm">{error}</div>
            )}

            {/* ── STEP: ENTITY CHOOSER ── */}
            {step === 'entity' && (
              <div className="space-y-3">
                <p className="text-sm text-gray text-center">
                  We&apos;ll tailor the form based on whether you&apos;re registering a company or yourself.
                </p>
                <button
                  type="button"
                  onClick={() => handleEntitySelect('BUSINESS')}
                  className="w-full text-left p-4 sm:p-5 border-2 border-gray-light rounded-lg hover:border-black transition"
                >
                  <div className="font-medium text-base">Business</div>
                  <div className="text-sm text-gray mt-0.5">LLC, JSC, sole proprietorship, or other registered legal entity.</div>
                </button>
                <button
                  type="button"
                  onClick={() => handleEntitySelect('INDIVIDUAL')}
                  className="w-full text-left p-4 sm:p-5 border-2 border-gray-light rounded-lg hover:border-black transition"
                >
                  <div className="font-medium text-base">Individual</div>
                  <div className="text-sm text-gray mt-0.5">Personal account — freelancer, contractor, or sole trader without a registered company.</div>
                </button>
              </div>
            )}

            {/* ── STEP: BUSINESS INFO ── */}
            {step === 'business' && (
              <div className="space-y-4">
                <Input label="Email" type="email" value={email} disabled hint="Email cannot be changed" />
                <SectionHeader title="Business Information" />
                <Input label="Legal company name" value={businessName} onChange={(e) => setBusinessName(e.target.value)} placeholder="Company LLC" required />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Legal form</label>
                    <select value={legalForm} onChange={(e) => setLegalForm(e.target.value)} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      {LEGAL_FORMS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Country of registration</label>
                    <select value={country} onChange={(e) => setCountry(e.target.value)} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      <option value="">Select country</option>
                      {COUNTRIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input label="Registration number" value={companyRegistrationNumber} onChange={(e) => setCompanyRegistrationNumber(e.target.value)} placeholder={country === 'GE' ? '9-digit Public Registry ID' : 'Company ID'} required />
                  <Input label="Tax ID (TIN)" value={companyTin} onChange={(e) => setCompanyTin(e.target.value)} placeholder="Tax identification number" hint="Often same as registration number" />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input label="Date of incorporation" type="date" value={dateOfIncorporation} onChange={(e) => setDateOfIncorporation(e.target.value)} required />
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Industry</label>
                    <select value={industry} onChange={(e) => { setIndustry(e.target.value); if (e.target.value !== 'Other') setCustomIndustry(''); }} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      <option value="">Select industry</option>
                      {INDUSTRIES.map((ind) => <option key={ind} value={ind}>{ind}</option>)}
                      <option value="Other">Other</option>
                    </select>
                  </div>
                </div>
                {industry === 'Other' && (
                  <Input label="Specify industry" value={customIndustry} onChange={(e) => setCustomIndustry(e.target.value)} required />
                )}
                <Input label="Registered address" value={registeredAddress} onChange={(e) => setRegisteredAddress(e.target.value)} placeholder="Street, city, postal code, country" required />
                <Input label="Website" type="url" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://example.com" hint="Optional" />

                <div className="flex flex-col sm:flex-row gap-3 pt-2">
                  <Button type="button" variant="outline" onClick={handleBack} className="sm:flex-1">Back</Button>
                  <Button type="button" variant="primary" onClick={handleNext} className="sm:flex-1">Continue</Button>
                </div>
              </div>
            )}

            {/* ── STEP: IDENTITY ── */}
            {step === 'identity' && (
              <div className="space-y-4">
                <SectionHeader
                  title={entityType === 'BUSINESS' ? 'Legal Representative' : 'Personal Information'}
                  hint={entityType === 'BUSINESS' ? 'The director or authorized signatory of the company.' : undefined}
                />
                {entityType === 'BUSINESS' && (
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Position</label>
                    <select value={representativePosition} onChange={(e) => setRepresentativePosition(e.target.value)} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      <option value="Director">Director</option>
                      <option value="CEO">CEO</option>
                      <option value="Partner">Partner</option>
                      <option value="Manager">Manager</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input label="First name" value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
                  <Input label="Last name" value={lastName} onChange={(e) => setLastName(e.target.value)} required />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input label="Middle name" value={middleName} onChange={(e) => setMiddleName(e.target.value)} hint="Optional" />
                  <Input label="Date of birth" type="date" value={dateOfBirth} onChange={(e) => setDateOfBirth(e.target.value)} required />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Nationality</label>
                    <select value={nationality} onChange={(e) => setNationality(e.target.value)} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      <option value="">Select</option>
                      {COUNTRIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Country of residence</label>
                    <select value={countryOfResidence} onChange={(e) => setCountryOfResidence(e.target.value)} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      <option value="">Select</option>
                      {COUNTRIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                    </select>
                  </div>
                </div>
                <Input label="Residential address" value={residentialAddress} onChange={(e) => setResidentialAddress(e.target.value)} placeholder="Street, city, postal code, country" required />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">ID type</label>
                    <select value={idType} onChange={(e) => setIdType(e.target.value as 'id_card' | 'passport' | 'driver_license')} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      <option value="id_card">ID card</option>
                      <option value="passport">Passport</option>
                      <option value="driver_license">Driver&apos;s license</option>
                    </select>
                  </div>
                  <Input label="ID number" value={idNumber} onChange={(e) => setIdNumber(e.target.value)} required />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input label="Personal Number" value={personalNumber} onChange={(e) => setPersonalNumber(e.target.value)} />
                  <Input label="Phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+995 ..." required />
                </div>
                {entityType === 'INDIVIDUAL' && (
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Country</label>
                    <select value={country} onChange={(e) => setCountry(e.target.value)} required
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                      <option value="">Select country</option>
                      {COUNTRIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                    </select>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row gap-3 pt-2">
                  <Button type="button" variant="outline" onClick={handleBack} className="sm:flex-1">Back</Button>
                  <Button type="button" variant="primary" onClick={handleNext} className="sm:flex-1">Continue</Button>
                </div>
              </div>
            )}

            {/* ── STEP: COMMERCIAL ── */}
            {step === 'commercial' && (
              <div className="space-y-4">
                <SectionHeader title="Commercial Activity" hint="Helps us tailor limits and risk policies for your account." />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input label="Expected monthly volume" type="number" min="0" step="0.01" value={expectedMonthlyVolume} onChange={(e) => setExpectedMonthlyVolume(e.target.value)} placeholder="USD equivalent" required />
                  <Input label="Average ticket size" type="number" min="0" step="0.01" value={averageTicketSize} onChange={(e) => setAverageTicketSize(e.target.value)} placeholder="USD equivalent" required />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-dark mb-1.5">Source of funds</label>
                  <select value={sourceOfFunds} onChange={(e) => setSourceOfFunds(e.target.value)} required
                    className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary">
                    {SOURCES_OF_FUNDS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                </div>

                <div className="flex flex-col sm:flex-row gap-3 pt-2">
                  <Button type="button" variant="outline" onClick={handleBack} className="sm:flex-1">Back</Button>
                  <Button type="button" variant="primary" onClick={handleNext} className="sm:flex-1">Continue</Button>
                </div>
              </div>
            )}

            {/* UBO step removed — Identomat KYB verifies one person (the legal
                representative we already collect in `identity`). Self-attested
                UBOs without verification were misleading; bring back per-UBO
                Identomat KYC links if we ever ship multi-UBO verification. */}

            {/* ── STEP: REVIEW ── */}
            {step === 'review' && (
              <div className="space-y-4">
                <p className="text-sm text-gray">
                  Please review your information. After submission your profile will be locked while our team reviews it.
                </p>

                <div className="bg-gray-50 rounded-lg divide-y divide-gray-light">
                  <ReviewRow label="Account type" value={entityType} />
                  {entityType === 'BUSINESS' && (
                    <>
                      <ReviewRow label="Company" value={`${businessName} (${legalForm})`} />
                      <ReviewRow label="Registration #" value={companyRegistrationNumber} />
                      <ReviewRow label="Tax ID" value={companyTin || '—'} />
                      <ReviewRow label="Country" value={country} />
                      <ReviewRow label="Industry" value={resolvedIndustry} />
                      <ReviewRow label="Date of incorporation" value={dateOfIncorporation} />
                      <ReviewRow label="Address" value={registeredAddress} />
                      <ReviewRow label="Website" value={website || '—'} />
                      <ReviewRow label="Representative" value={`${firstName} ${lastName} (${representativePosition})`} />
                    </>
                  )}
                  {entityType === 'INDIVIDUAL' && (
                    <>
                      <ReviewRow label="Name" value={`${firstName}${middleName ? ' ' + middleName : ''} ${lastName}`} />
                      <ReviewRow label="DOB" value={dateOfBirth} />
                      <ReviewRow label="Country" value={country} />
                      <ReviewRow label="Nationality" value={nationality} />
                    </>
                  )}
                  <ReviewRow label="ID" value={`${idType} · ${idNumber}`} />
                  <ReviewRow label="Phone" value={phone} />
                  <ReviewRow label="Expected monthly volume (USD)" value={expectedMonthlyVolume} />
                  <ReviewRow label="Average ticket size (USD)" value={averageTicketSize} />
                  <ReviewRow label="Source of funds" value={sourceOfFunds} />
                </div>

                <div className="bg-amber-50 border border-amber-200 p-3 rounded-lg text-sm text-amber-900">
                  ⚠ Once submitted, you cannot edit these details until the review is complete.
                </div>

                <div className="flex flex-col sm:flex-row gap-3 pt-2">
                  <Button type="button" variant="outline" onClick={handleBack} className="sm:flex-1">Edit</Button>
                  <Button type="button" variant="primary" onClick={handleOwnerSubmit} className="sm:flex-1" isLoading={isSubmitting}>
                    Submit for Verification
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

// Small label/value row used in the review screen.
function ReviewRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-4 px-4 py-2.5 text-sm">
      <span className="text-gray font-medium sm:flex-shrink-0">{label}</span>
      <span className="text-gray-dark break-words sm:text-right">{value}</span>
    </div>
  );
}
