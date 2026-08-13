/**
 * GET /api/agent/email-config
 *
 * Returns merchant's Resend API key + from address for direct email sending.
 * Agent uses this to send device verification OTPs directly via Resend.
 * RIFT never sees the OTP content — only provides the sending credentials.
 *
 * Pillar 8: agent sends emails directly, RIFT is just a config source.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateAgent } from '@/lib/agent-auth';
import { getMerchantEmailConfig } from '@/lib/merchant-email-config';

export async function GET(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const config = await getMerchantEmailConfig(agentAuth.merchantId);
  if (!config) {
    return NextResponse.json({
      resendApiKey: null,
      fromAddress: null,
      message: 'Email not configured — set up custom email in RIFT dashboard',
    });
  }

  return NextResponse.json({
    resendApiKey: config.resendApiKey,
    fromAddress: config.fromAddress,
  });
}
