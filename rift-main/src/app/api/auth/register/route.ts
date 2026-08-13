import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { hashPassword, validatePassword } from '@/lib/auth';
import { generateToken, hashToken } from '@/lib/crypto';
import { sendVerificationEmail } from '@/lib/email';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';

// Registration accepts two flavours of input, branched by entityType:
//   BUSINESS:   { entityType, email, password, businessName, country }
//   INDIVIDUAL: { entityType, email, password, firstName, lastName, country }
// The server stores all fields. For INDIVIDUAL we synthesise businessName as
// "${firstName} ${lastName}" so the rest of the dashboard (which reads
// businessName as the display name) keeps working without conditionals.
export async function POST(request: NextRequest) {
  try {
    // Block registration on custom domains — only allowed on rift.ge
    const reqHeaders = await headers();
    if (reqHeaders.get('x-merchant-id')) {
      return NextResponse.json(
        { error: 'Registration is only available on rift.ge' },
        { status: 403 }
      );
    }

    // Fail-closed IP rate limit (proxy-trust gated, see resolveClientIp)
    const ipGate = await enforceRateLimit(rateLimiters.register, resolveClientIp(request.headers));
    if (!ipGate.allowed) return ipGate.response;

    const body = await request.json();
    const {
      email,
      password,
      country,
      entityType,
      businessName,
      firstName,
      lastName,
    } = body as {
      email?: string;
      password?: string;
      country?: string;
      entityType?: 'BUSINESS' | 'INDIVIDUAL';
      businessName?: string;
      firstName?: string;
      lastName?: string;
    };

    // Common required fields
    if (!email || !password || !country || !entityType) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    if (entityType !== 'BUSINESS' && entityType !== 'INDIVIDUAL') {
      return NextResponse.json({ error: 'Invalid entityType' }, { status: 400 });
    }

    // Path-specific required fields
    if (entityType === 'BUSINESS') {
      if (!businessName || !businessName.trim()) {
        return NextResponse.json({ error: 'businessName is required for business accounts' }, { status: 400 });
      }
    } else {
      if (!firstName || !firstName.trim() || !lastName || !lastName.trim()) {
        return NextResponse.json({ error: 'firstName and lastName are required for individual accounts' }, { status: 400 });
      }
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json({ error: 'Invalid email format' }, { status: 400 });
    }

    // Validate password
    const passwordValidation = validatePassword(password);
    if (!passwordValidation.valid) {
      return NextResponse.json(
        { error: 'Invalid password', details: passwordValidation.errors },
        { status: 400 }
      );
    }

    // Check if email already exists
    const existingMerchant = await prisma.merchant.findUnique({
      where: { email: email.toLowerCase() },
    });

    if (existingMerchant) {
      return NextResponse.json(
        { error: 'An account with this email already exists' },
        { status: 409 }
      );
    }

    // Hash password
    const passwordHash = await hashPassword(password);

    // Generate verification token
    const verificationToken = generateToken();
    const tokenHash = hashToken(verificationToken);
    const tokenExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    // Derive businessName for INDIVIDUAL so existing display code (which reads
    // `merchant.businessName` everywhere as the canonical display name)
    // works without per-entityType branching downstream.
    const resolvedBusinessName =
      entityType === 'BUSINESS'
        ? businessName!.trim()
        : `${firstName!.trim()} ${lastName!.trim()}`;

    const merchant = await prisma.$transaction(async (tx) => {
      const newMerchant = await tx.merchant.create({
        data: {
          email: email.toLowerCase(),
          passwordHash,
          entityType,
          businessName: resolvedBusinessName,
          firstName: entityType === 'INDIVIDUAL' ? firstName!.trim() : null,
          lastName: entityType === 'INDIVIDUAL' ? lastName!.trim() : null,
          country,
          authProvider: 'CREDENTIALS',
          status: 'PENDING_VERIFICATION',
        },
      });

      await tx.verificationToken.create({
        data: {
          merchantId: newMerchant.id,
          token: tokenHash,
          type: 'email_verification',
          expiresAt: tokenExpiry,
        },
      });

      return newMerchant;
    });

    // Send verification email
    const emailResult = await sendVerificationEmail(
      merchant.email,
      verificationToken,
      merchant.businessName
    );

    if (!emailResult.success) {
      console.error('Failed to send verification email:', emailResult.error);
    }

    return NextResponse.json(
      {
        message: 'Registration successful. Please check your email to verify your account.',
        merchantId: merchant.id,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('Registration error:', error);
    return NextResponse.json(
      { error: 'An error occurred during registration' },
      { status: 500 }
    );
  }
}
