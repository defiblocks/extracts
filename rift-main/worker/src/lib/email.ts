/**
 * Minimal Resend client + email templates for worker-side cron jobs.
 *
 * PARITY: mirrors src/lib/email.ts (rift Next.js side). The worker has its
 * own rootDir per tsconfig.json + lacks the Resend SDK, so we duplicate
 * the templates and call Resend's REST API directly. Keep the HTML in
 * sync with the rift side — diverging templates will confuse merchants
 * who get the same notification from different paths.
 *
 * Used by:
 *   - worker/src/jobs/identomat-poll.ts — emails merchants when the
 *     stuck-session recovery cron finalizes their verification (cases
 *     where the user closed the browser before the polling page won).
 */

const FROM_EMAIL = process.env.EMAIL_FROM || 'noreply@rift.app';
const DEFAULT_APP_URL = process.env.NEXTAUTH_URL || 'https://rift.ge';
const RESEND_API_URL = 'https://api.resend.com/emails';

export interface SendEmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * POST to Resend's REST API directly — avoids pulling the @resend/node SDK
 * into the worker bundle. Errors logged but never thrown; callers treat
 * email failures as non-fatal (the merchant can still see status in the
 * dashboard on next login).
 */
async function sendEmail(
  to: string,
  subject: string,
  html: string,
): Promise<SendEmailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[worker/email] RESEND_API_KEY not set — skipping email send to', to);
    return { success: false, error: 'RESEND_API_KEY not configured' };
  }
  try {
    const res = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ from: FROM_EMAIL, to, subject, html }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text();
      console.error(`[worker/email] Resend ${res.status} for ${to}: ${text.slice(0, 300)}`);
      return { success: false, error: `Resend HTTP ${res.status}` };
    }
    const data = (await res.json().catch(() => ({}))) as { id?: string };
    return { success: true, messageId: data.id };
  } catch (err) {
    console.error('[worker/email] send exception:', err);
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * PARITY with src/lib/email.ts sendVerifiedEmail. Kept template-identical
 * (any copy change must be applied in both files).
 */
export async function sendVerifiedEmail(
  email: string,
  businessName: string,
): Promise<SendEmailResult> {
  const dashboardUrl = `${DEFAULT_APP_URL}/dashboard`;
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>
      <h2 style="color: #22c55e;">Verification Complete</h2>
      <p>Hi ${escapeHtml(businessName)},</p>
      <p>Your account has been verified. You can now create invoices and accept transactions.</p>
      <div style="text-align: center; margin: 30px 0;">
        <a href="${dashboardUrl}" style="background-color: #b6e0d3; color: #000; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          Go to Dashboard
        </a>
      </div>
      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">
      <p style="color: #999; font-size: 12px;">Thank you for choosing RIFT.</p>
    </body>
    </html>
  `;
  return sendEmail(email, 'Your RIFT account has been verified', html);
}

/**
 * PARITY with src/lib/email.ts sendVerificationRejectedEmail.
 */
export async function sendVerificationRejectedEmail(
  email: string,
  businessName: string,
  reason: string,
): Promise<SendEmailResult> {
  const onboardingUrl = `${DEFAULT_APP_URL}/onboarding`;
  const safeReason = reason && reason.trim().length > 0
    ? escapeHtml(reason)
    : 'Verification could not be completed.';
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>
      <h2 style="color: #f59e0b;">Verification Could Not Be Completed</h2>
      <p>Hi ${escapeHtml(businessName)},</p>
      <p>We were unable to verify your account on this attempt.</p>
      <div style="background-color: #fef3c7; padding: 16px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #f59e0b;">
        <p style="margin: 0;"><strong>Reason:</strong> ${safeReason}</p>
      </div>
      <p>Please review your information and start verification again.</p>
      <div style="text-align: center; margin: 30px 0;">
        <a href="${onboardingUrl}" style="background-color: #fef3c7; color: #000; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          Update Profile
        </a>
      </div>
      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">
      <p style="color: #999; font-size: 12px;">If you have questions, please contact support.</p>
    </body>
    </html>
  `;
  return sendEmail(email, 'RIFT account verification — action required', html);
}
