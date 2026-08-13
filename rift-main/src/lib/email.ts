import { Resend } from 'resend';

// Initialize Resend lazily to avoid build-time errors
let resend: Resend | null = null;

function getResendClient(): Resend {
  if (!resend) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      throw new Error('RESEND_API_KEY environment variable is not set');
    }
    resend = new Resend(apiKey);
  }
  return resend;
}

const FROM_EMAIL = process.env.EMAIL_FROM || 'noreply@rift.app';

/** Escape HTML special characters to prevent injection in email templates. */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const DEFAULT_APP_URL = process.env.NEXTAUTH_URL || 'http://localhost:3000';

function getBaseUrl(merchantDomain?: string | null): string {
  if (merchantDomain) return `https://${merchantDomain}`;
  return DEFAULT_APP_URL;
}

export interface SendEmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export interface MerchantEmailConfig {
  resendApiKey: string;    // already decrypted plaintext
  fromAddress: string;
  replyTo?: string;
}

/**
 * Send an email using Resend.
 */
async function sendEmail(
  to: string,
  subject: string,
  html: string
): Promise<SendEmailResult> {
  try {
    const client = getResendClient();
    const { data, error } = await client.emails.send({
      from: FROM_EMAIL,
      to,
      subject,
      html,
    });

    if (error) {
      console.error('Email send error:', error);
      return { success: false, error: error.message };
    }

    return { success: true, messageId: data?.id };
  } catch (error) {
    console.error('Email send exception:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Send email verification email.
 */
export async function sendVerificationEmail(
  email: string,
  token: string,
  businessName: string,
  merchantDomain?: string | null
): Promise<SendEmailResult> {
  const baseUrl = getBaseUrl(merchantDomain);
  const verifyUrl = `${baseUrl}/api/auth/verify-email?token=${token}`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #000;">Verify Your Email</h2>

      <p>Hi ${businessName},</p>

      <p>Thank you for registering with RIFT. Please verify your email address by clicking the button below:</p>

      <div style="text-align: center; margin: 30px 0;">
        <a href="${verifyUrl}" style="background-color: #b6e0d3; color: #000; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          Verify Email
        </a>
      </div>

      <p style="color: #666; font-size: 14px;">Or copy and paste this link into your browser:</p>
      <p style="color: #666; font-size: 14px; word-break: break-all;">${verifyUrl}</p>

      <p style="color: #666; font-size: 14px;">This link will expire in 24 hours.</p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">If you didn't create an account with RIFT, you can safely ignore this email.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'Verify your RIFT account', html);
}

/**
 * Send password reset email.
 */
export async function sendPasswordResetEmail(
  email: string,
  token: string,
  merchantDomain?: string | null
): Promise<SendEmailResult> {
  const baseUrl = getBaseUrl(merchantDomain);
  const resetUrl = `${baseUrl}/reset-password?token=${token}`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #000;">Reset Your Password</h2>

      <p>You requested a password reset for your RIFT account. Click the button below to set a new password:</p>

      <div style="text-align: center; margin: 30px 0;">
        <a href="${resetUrl}" style="background-color: #b6e0d3; color: #000; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          Reset Password
        </a>
      </div>

      <p style="color: #666; font-size: 14px;">Or copy and paste this link into your browser:</p>
      <p style="color: #666; font-size: 14px; word-break: break-all;">${resetUrl}</p>

      <p style="color: #666; font-size: 14px;">This link will expire in 1 hour.</p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">If you didn't request a password reset, you can safely ignore this email. Your password will remain unchanged.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'Reset your RIFT password', html);
}

/**
 * Send 2FA enabled notification.
 */
export async function sendTwoFactorEnabledEmail(
  email: string,
  businessName: string
): Promise<SendEmailResult> {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #000;">Two-Factor Authentication Enabled</h2>

      <p>Hi ${businessName},</p>

      <p>Two-factor authentication has been successfully enabled on your RIFT account. Your account is now more secure.</p>

      <p>From now on, you'll need to enter a code from your authenticator app when signing in.</p>

      <p style="background-color: #fef3c7; padding: 15px; border-radius: 8px; color: #92400e;">
        <strong>Important:</strong> If you ever lose access to your authenticator app, you can recover your account using your registered email address.
      </p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">If you didn't enable 2FA, please contact support immediately.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'Two-Factor Authentication Enabled - RIFT', html);
}

/**
 * Send payment received notification to merchant.
 */
export async function sendPaymentReceivedEmail(
  email: string,
  businessName: string,
  invoiceId: string,
  amount: string,
  asset: string,
  merchantDomain?: string | null
): Promise<SendEmailResult> {
  const baseUrl = getBaseUrl(merchantDomain);
  const dashboardUrl = `${baseUrl}/dashboard/requisites/${invoiceId}`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #22c55e;">Deposit Received!</h2>

      <p>Hi ${businessName},</p>

      <p>Great news! You've received a deposit:</p>

      <div style="background-color: #f4f4f4; padding: 20px; border-radius: 8px; margin: 20px 0;">
        <p style="margin: 0;"><strong>Amount:</strong> ${amount} ${asset}</p>
        <p style="margin: 10px 0 0;"><strong>Requisites ID:</strong> ${invoiceId}</p>
      </div>

      <div style="text-align: center; margin: 30px 0;">
        <a href="${dashboardUrl}" style="background-color: #b6e0d3; color: #000; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          View Details
        </a>
      </div>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">You're receiving this email because you have email notifications enabled.</p>
    </body>
    </html>
  `;

  return sendEmail(email, `Deposit Received - ${amount} ${asset}`, html);
}

/**
 * Send refund pending notification to merchant.
 */
export async function sendRefundPendingEmail(
  email: string,
  businessName: string,
  refundId: string,
  amount: string,
  asset: string,
  toAddress: string,
  reason: string,
  merchantDomain?: string | null
): Promise<SendEmailResult> {
  const baseUrl = getBaseUrl(merchantDomain);
  const refundsUrl = `${baseUrl}/dashboard/refunds`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #ef4444;">Refund Action Required</h2>

      <p>Hi ${businessName},</p>

      <p>A refund needs to be processed from your wallet:</p>

      <div style="background-color: #fef2f2; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #ef4444;">
        <p style="margin: 0;"><strong>Refund Amount:</strong> ${amount} ${asset}</p>
        <p style="margin: 10px 0 0;"><strong>To Address:</strong></p>
        <p style="margin: 5px 0 0; font-family: monospace; font-size: 12px; word-break: break-all;">${toAddress}</p>
        <p style="margin: 10px 0 0;"><strong>Reason:</strong> ${reason}</p>
      </div>

      <p>Since RIFT is non-custodial, you'll need to manually send this refund from your wallet.</p>

      <div style="text-align: center; margin: 30px 0;">
        <a href="${refundsUrl}" style="background-color: #ef4444; color: #fff; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          View Refunds
        </a>
      </div>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">After sending the refund, enter the transaction hash in your dashboard to mark it complete.</p>
    </body>
    </html>
  `;

  return sendEmail(email, `Refund Required - ${amount} ${asset}`, html);
}

/**
 * Send requisite to customer with checkout link.
 */
export async function sendInvoiceToCustomerEmail(
  email: string,
  merchantName: string,
  invoiceId: string,
  description: string | null,
  fiatAmount: string,
  fiatCurrency: string,
  // Null for customer_choice invoices — customer picks the (asset, network)
  // at checkout, so the email shows fiat amount + link only.
  cryptoAmount: string | null,
  cryptoAsset: string | null,
  network: string | null,
  expiresAt: Date,
  merchantDomain: string | null,
  merchantEmailConfig: MerchantEmailConfig,
  // IANA timezone for the expires-at display. Caller should pass the
  // merchant's browser timezone (from the `rift-tz` cookie) so the
  // recipient sees a sensible local time. Defaults to Asia/Tbilisi
  // (the product's home market).
  timeZone?: string,
): Promise<SendEmailResult> {
  const customerPicks = !cryptoAsset || !network || !cryptoAmount;
  const baseUrl = getBaseUrl(merchantDomain);
  const checkoutUrl = `${baseUrl}/checkout/${invoiceId}`;
  // Format expires-at in the merchant's local timezone (passed in from the
  // `rift-tz` cookie). Fall back to Asia/Tbilisi — the product's home
  // market — so we never show "UTC" when a timezone is unknown.
  const resolvedTz = timeZone || 'Asia/Tbilisi';
  let tzLabel = resolvedTz;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: resolvedTz,
      timeZoneName: 'short',
    }).formatToParts(expiresAt);
    const namePart = parts.find((p) => p.type === 'timeZoneName')?.value;
    if (namePart) tzLabel = namePart;
  } catch {
    // Fall back to IANA name if Intl can't format the short name.
  }
  const expiresFormatted = expiresAt.toLocaleString('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: resolvedTz,
  }) + ` ${tzLabel}`;

  const networkLabels: Record<string, string> = {
    ETHEREUM: 'Ethereum',
    POLYGON: 'Polygon',
    TRON: 'TRON',
  };
  const networkLabel = network ? (networkLabels[network] || escapeHtml(network)) : '';
  const safeMerchantName = escapeHtml(merchantName);
  const safeDescription = description ? escapeHtml(description) : null;

  // Asset detail rows — replaced with a "Choose at checkout" row when the
  // invoice is in customer_choice pre-pick state.
  const payWithRows = customerPicks
    ? `
                  <tr>
                    <td style="color: #888; font-size: 13px;">Send</td>
                    <td style="text-align: right; font-size: 14px; font-weight: 600; color: #333;">Choose at checkout</td>
                  </tr>
                  <tr><td colspan="2" style="height: 8px;"></td></tr>`
    : `
                  <tr>
                    <td style="color: #888; font-size: 13px;">Send</td>
                    <td style="text-align: right; font-size: 14px; font-weight: 600; color: #333;">${escapeHtml(cryptoAmount!)} ${escapeHtml(cryptoAsset!)}</td>
                  </tr>
                  <tr><td colspan="2" style="height: 8px;"></td></tr>
                  <tr>
                    <td style="color: #888; font-size: 13px;">Network</td>
                    <td style="text-align: right; font-size: 14px; font-weight: 600; color: #333;">${networkLabel}</td>
                  </tr>
                  <tr><td colspan="2" style="height: 8px;"></td></tr>`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #1a1a1a; margin: 0; padding: 0; background-color: #f0f0f0;">
      <div style="max-width: 560px; margin: 0 auto; padding: 32px 16px;">
        <!-- Card -->
        <div style="background: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 2px 8px rgba(0,0,0,0.06);">
          <!-- Header -->
          <div style="background-color: #1a1a1a; padding: 28px 32px; text-align: center;">
            <h1 style="color: #ffffff; margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.3px;">${safeMerchantName}</h1>
          </div>

          <!-- Body -->
          <div style="padding: 32px;">
            <!-- Requisites label + description -->
            <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom: 24px;">
              <tr>
                <td>
                  <span style="display: inline-block; background: #f0f0f0; color: #666; font-size: 11px; font-weight: 600; letter-spacing: 0.8px; text-transform: uppercase; padding: 4px 10px; border-radius: 4px;">Requisites</span>
                </td>
              </tr>
            </table>
            ${safeDescription ? `<p style="color: #555; margin: 0 0 24px; font-size: 15px;">${safeDescription}</p>` : ''}

            <!-- Amount box -->
            <div style="background: #fafafa; border: 1px solid #eee; border-radius: 12px; padding: 24px; margin-bottom: 28px;">
              <p style="margin: 0; font-size: 32px; font-weight: 700; color: #000; letter-spacing: -0.5px;">${escapeHtml(fiatCurrency)} ${escapeHtml(fiatAmount)}</p>
              <div style="margin-top: 16px; padding-top: 16px; border-top: 1px solid #eee;">
                <table width="100%" cellpadding="0" cellspacing="0" border="0">
                  ${payWithRows}
                  <tr>
                    <td style="color: #888; font-size: 13px;">Expires</td>
                    <td style="text-align: right; font-size: 13px; color: #999;">${expiresFormatted}</td>
                  </tr>
                </table>
              </div>
            </div>

            <!-- CTA button -->
            <div style="text-align: center; margin-bottom: 24px;">
              <a href="${checkoutUrl}" style="background-color: #b6e0d3; color: #000; padding: 14px 48px; text-decoration: none; border-radius: 10px; font-weight: 700; display: inline-block; font-size: 15px; letter-spacing: -0.2px;">
                Open Requisite &rsaquo;
              </a>
            </div>

            <!-- Fallback link -->
            <p style="color: #999; font-size: 12px; text-align: center; margin: 0 0 4px;">Or open this link in your browser:</p>
            <p style="font-size: 12px; word-break: break-all; text-align: center; margin: 0;">
              <a href="${checkoutUrl}" style="color: #888; text-decoration: underline;">${checkoutUrl}</a>
            </p>
          </div>

          <!-- Footer -->
          <div style="padding: 20px 32px; border-top: 1px solid #f0f0f0; background: #fafafa;">
            <p style="color: #aaa; font-size: 11px; text-align: center; margin: 0;">
              This requisite was sent by ${safeMerchantName}. If you didn't expect this, you can safely ignore it.
            </p>
          </div>
        </div>
      </div>
    </body>
    </html>
  `;

  const subject = `Requisites from ${merchantName} - ${fiatCurrency} ${fiatAmount}`;
  try {
    const client = new Resend(merchantEmailConfig.resendApiKey);
    const { data, error } = await client.emails.send({
      from: merchantEmailConfig.fromAddress,
      to: email,
      replyTo: merchantEmailConfig.replyTo || undefined,
      subject,
      html,
    });

    if (error) {
      console.error('Requisites email send error (merchant Resend):', error.message);
      return { success: false, error: error.message };
    }
    return { success: true, messageId: data?.id };
  } catch (error) {
    console.error('Requisites email send exception (merchant Resend):', error instanceof Error ? error.message : 'Unknown error');
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Send team member invite email.
 */
export async function sendTeamInviteEmail(
  email: string,
  inviteToken: string,
  merchantName: string,
  role: string,
  merchantDomain?: string | null
): Promise<SendEmailResult> {
  const baseUrl = getBaseUrl(merchantDomain);
  const inviteUrl = `${baseUrl}/accept-invite?token=${inviteToken}`;

  const roleLabels: Record<string, string> = {
    ADMIN: 'Administrator',
    OPERATOR: 'Operator',
    ACCOUNTANT: 'Accountant',
    AUDITOR: 'Auditor',
    VIEWER: 'Viewer',
  };
  const roleLabel = roleLabels[role] || role;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #000;">You've Been Invited!</h2>

      <p>You've been invited to join <strong>${merchantName}</strong> on RIFT as a <strong>${roleLabel}</strong>.</p>

      <p>Click the button below to set your password and activate your account:</p>

      <div style="text-align: center; margin: 30px 0;">
        <a href="${inviteUrl}" style="background-color: #b6e0d3; color: #000; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          Accept Invitation
        </a>
      </div>

      <p style="color: #666; font-size: 14px;">Or copy and paste this link into your browser:</p>
      <p style="color: #666; font-size: 14px; word-break: break-all;">${inviteUrl}</p>

      <p style="color: #666; font-size: 14px;">This invitation will expire in 7 days.</p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">If you weren't expecting this invitation, you can safely ignore this email.</p>
    </body>
    </html>
  `;

  return sendEmail(email, `You've been invited to join ${merchantName} on RIFT`, html);
}

/**
 * Alert merchant: someone tried to change their wallet xpub but it was blocked.
 */
export async function sendWalletChangeBlockedEmail(
  email: string,
  network: string,
  attemptedAddress: string,
): Promise<SendEmailResult> {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #ef4444;">DeFi Tracker: Wallet Change Blocked</h2>

      <p>An attempt was made to change your <strong>${network}</strong> wallet via the DeFi Tracker, but it was <strong>blocked</strong> because your current wallet already has deposit addresses assigned to requisites.</p>

      <div style="background-color: #fef2f2; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #ef4444;">
        <p style="margin: 0;"><strong>Network:</strong> ${network}</p>
        <p style="margin: 10px 0 0;"><strong>Attempted first address:</strong></p>
        <p style="margin: 5px 0 0; font-family: monospace; font-size: 12px; word-break: break-all;">${attemptedAddress}</p>
      </div>

      <p style="background-color: #fef3c7; padding: 15px; border-radius: 8px; color: #92400e;">
        <strong>Action required:</strong> If you did not initiate this change, your agent API key may be compromised. Revoke all agent API keys immediately from your dashboard.
      </p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">This is an automated notification from RIFT.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'Security Alert: DeFi Tracker Wallet Change Blocked - RIFT', html);
}

/**
 * Notify merchant: their wallet xpub was successfully updated.
 */
export async function sendWalletChangedEmail(
  email: string,
  network: string,
  newFirstAddress: string,
): Promise<SendEmailResult> {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #f59e0b;">DeFi Tracker: Wallet Updated</h2>

      <p>Your <strong>${network}</strong> wallet was updated via the DeFi Tracker. Future deposit addresses will be derived from the new wallet.</p>

      <div style="background-color: #fef3c7; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #f59e0b;">
        <p style="margin: 0;"><strong>Network:</strong> ${network}</p>
        <p style="margin: 10px 0 0;"><strong>New first address:</strong></p>
        <p style="margin: 5px 0 0; font-family: monospace; font-size: 12px; word-break: break-all;">${newFirstAddress}</p>
      </div>

      <p>If you did not initiate this change, revoke your agent API keys immediately from your dashboard.</p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">This is an automated notification from RIFT.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'DeFi Tracker: Wallet Updated - RIFT', html);
}

/**
 * Notify merchant: their account has been approved by admin.
 */
/**
 * Notify merchant: KYC/KYB verification approved. Sent by the admin Verify
 * endpoint (Phase 1 manual) and the Identomat webhook handler (Phase 2).
 * Distinct from sendMerchantApprovalEmail (which fires for the
 * PENDING_APPROVAL → ACTIVE transition); this one specifically signals that
 * verifiedAt was just set and invoice creation is unlocked.
 */
export async function sendVerifiedEmail(
  email: string,
  businessName: string,
): Promise<SendEmailResult> {
  const baseUrl = DEFAULT_APP_URL;
  const dashboardUrl = `${baseUrl}/dashboard`;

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
      <p>Your account has been verified. You can now create requisites and accept transactions.</p>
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
 * Notify merchant: Identomat verification returned REJECTED. The merchant
 * now sees "Not Verified" in their dashboard and can edit their profile
 * + resubmit verification. We pipe Identomat's reject_reason.description
 * through verbatim — it's typically short and clear enough for the merchant
 * ("Document expired", "Face does not match document", etc.).
 */
export async function sendVerificationRejectedEmail(
  email: string,
  businessName: string,
  reason: string,
): Promise<SendEmailResult> {
  const baseUrl = DEFAULT_APP_URL;
  const onboardingUrl = `${baseUrl}/onboarding`;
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

/**
 * Notify merchant: verification was revoked by admin. The merchant will
 * see a "Not Verified" banner on next dashboard visit and can resubmit at
 * /onboarding. Reason is optional and surfaced as-is.
 */
export async function sendRevocationEmail(
  email: string,
  businessName: string,
  reason: string,
): Promise<SendEmailResult> {
  const baseUrl = DEFAULT_APP_URL;
  const onboardingUrl = `${baseUrl}/onboarding`;
  const reasonBlock = reason
    ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>`
    : '';

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>
      <h2 style="color: #f59e0b;">Verification Status Updated</h2>
      <p>Hi ${escapeHtml(businessName)},</p>
      <p>Your account verification has been revoked. Requisite creation is paused until you resubmit your profile and the new submission is approved.</p>
      ${reasonBlock}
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

  return sendEmail(email, 'RIFT account verification revoked', html);
}

export async function sendMerchantApprovalEmail(
  email: string,
  businessName: string,
): Promise<SendEmailResult> {
  const baseUrl = DEFAULT_APP_URL;
  const dashboardUrl = `${baseUrl}/dashboard`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #22c55e;">Account Approved!</h2>

      <p>Hi ${escapeHtml(businessName)},</p>

      <p>Your RIFT merchant account has been reviewed and approved. You now have full access to the dashboard.</p>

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

  return sendEmail(email, 'Your RIFT account has been approved', html);
}

/**
 * Notify merchant: their wallet was reset via the dashboard.
 */
export async function sendWalletResetEmail(
  email: string,
  network: string,
): Promise<SendEmailResult> {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #f59e0b;">DeFi Tracker: Wallet Reset</h2>

      <p>Your <strong>${network}</strong> wallet was reset via the DeFi Tracker. The existing extended public key has been cleared.</p>

      <div style="background-color: #fef3c7; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #f59e0b;">
        <p style="margin: 0;"><strong>Network:</strong> ${network}</p>
        <p style="margin: 10px 0 0;">The DeFi Tracker will register a new wallet on its next connection.</p>
      </div>

      <p>If you did not initiate this reset, your account may be compromised. Change your password and revoke all agent API keys immediately.</p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">This is an automated notification from RIFT.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'DeFi Tracker: Wallet Reset - RIFT', html);
}

/**
 * Send requisite paid notification to merchant.
 */
export async function sendInvoicePaidEmail(
  email: string,
  businessName: string,
  invoiceId: string,
  fiatAmount: string,
  fiatCurrency: string,
  cryptoAmount: string,
  cryptoAsset: string,
  merchantDomain?: string | null
): Promise<SendEmailResult> {
  const baseUrl = getBaseUrl(merchantDomain);
  const dashboardUrl = `${baseUrl}/dashboard`;

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #22c55e;">Requisites Paid!</h2>

      <p>Hi ${businessName},</p>

      <p>Your requisite has been fully paid:</p>

      <div style="background-color: #dcfce7; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #22c55e;">
        <p style="margin: 0;"><strong>Requisites ID:</strong> ${invoiceId}</p>
        <p style="margin: 10px 0 0;"><strong>Amount:</strong> ${fiatCurrency} ${fiatAmount}</p>
        <p style="margin: 10px 0 0;"><strong>Received:</strong> ${cryptoAmount} ${cryptoAsset}</p>
      </div>

      <div style="text-align: center; margin: 30px 0;">
        <a href="${dashboardUrl}" style="background-color: #22c55e; color: #fff; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">
          Go to Dashboard
        </a>
      </div>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">Thank you for using RIFT!</p>
    </body>
    </html>
  `;

  return sendEmail(email, `Requisites Paid - ${fiatCurrency} ${fiatAmount}`, html);
}

/**
 * Notify merchant: enclave config change approval requested.
 */
export async function sendCosignApprovalEmail(
  email: string,
  action: string,
  params: Record<string, unknown>,
): Promise<SendEmailResult> {
  // Human-readable action names
  const ACTION_LABELS: Record<string, string> = {
    register_deposit_addresses: 'Deposit addresses registered',
    update_exchange_config: 'Exchange provider configured',
    delete_exchange_config: 'Exchange provider removed',
    set_policy: 'Transfer policy updated',
    toggle_conversion: 'Auto-conversion toggled',
    reset_wallet: 'Wallet reset',
    import_rift_totp: '2FA provisioned',
  };
  const actionDisplay = ACTION_LABELS[action] || action.replace(/_/g, ' ');

  // Build details section based on action type
  let detailsHtml = '';
  if (params.network) {
    detailsHtml += `<p style="margin: 0;"><strong>Network:</strong> ${params.network}</p>`;
  }
  if (params.providerId) {
    detailsHtml += `<p style="margin: 10px 0 0;"><strong>Provider:</strong> ${params.providerId}</p>`;
  }
  if (params.address) {
    detailsHtml += `<p style="margin: 10px 0 0;"><strong>Address:</strong></p>`;
    detailsHtml += `<p style="margin: 5px 0 0; font-family: monospace; font-size: 12px; word-break: break-all;">${params.address}</p>`;
  }
  if (params.enabled !== undefined) {
    detailsHtml += `<p style="margin: 10px 0 0;"><strong>Enabled:</strong> ${params.enabled ? 'Yes' : 'No'}</p>`;
  }
  // If no relevant details, just show the action name alone

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #16a34a;">DeFi Tracker: Configuration Updated</h2>

      <p>A co-signed configuration change has been applied to your DeFi Tracker.</p>

      <div style="background-color: #f0fdf4; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #16a34a;">
        <p style="margin: 0;"><strong>Action:</strong> ${actionDisplay}</p>
        ${detailsHtml}
      </div>

      <p>This change was approved in the RIFT dashboard and verified with two-phase TOTP.</p>

      <p style="background-color: #fef2f2; padding: 15px; border-radius: 8px; color: #991b1b;">
        <strong>Security:</strong> If you did not initiate this change, your account may be compromised. Contact support immediately.
      </p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">This is an automated notification from RIFT.</p>
    </body>
    </html>
  `;

  return sendEmail(email, `DeFi Tracker: ${actionDisplay} - RIFT`, html);
}

/**
 * Notify merchant: payment flagged by KYT screening.
 */
export async function sendKytFlaggedEmail(
  email: string,
  params: {
    invoiceId: string;
    paymentId: string;
    amount: string;
    asset: string;
    network: string;
    riskScore: number;
    topSignals: Array<{ category: string; score: number }>;
    senderAddress: string;
  },
): Promise<SendEmailResult> {
  const signalsList = params.topSignals
    .map(s => `<li>${s.category.replace(/_/g, ' ')}: ${(s.score * 100).toFixed(1)}%</li>`)
    .join('');

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #ef4444;">Payment Flagged by KYT Screening</h2>

      <p>A payment on your account has been flagged during automated KYT screening and requires your review.</p>

      <div style="background-color: #fef2f2; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #ef4444;">
        <p style="margin: 0;"><strong>Amount:</strong> ${params.amount} ${params.asset} on ${params.network}</p>
        <p style="margin: 10px 0 0;"><strong>Risk Score:</strong> ${(params.riskScore * 100).toFixed(0)}%</p>
        <p style="margin: 10px 0 0;"><strong>Sender:</strong></p>
        <p style="margin: 5px 0 0; font-family: monospace; font-size: 12px; word-break: break-all;">${params.senderAddress}</p>
        ${signalsList ? `<p style="margin: 10px 0 0;"><strong>Flagged categories:</strong></p><ul style="margin: 5px 0 0; padding-left: 20px;">${signalsList}</ul>` : ''}
      </div>

      <p>Log into your RIFT dashboard to review this payment and decide:</p>
      <ul>
        <li><strong>Accept & Forward</strong> — proceed with settlement despite the flag</li>
        <li><strong>Refund to Customer</strong> — return the funds to the sender</li>
      </ul>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">This is an automated notification from RIFT.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'Payment Flagged — KYT Screening Alert - RIFT', html);
}

/**
 * Send TOTP recovery OTP code via email.
 * Used when merchant has lost access to their authenticator app.
 */
export async function sendTotpRecoveryEmail(
  email: string,
  code: string,
): Promise<SendEmailResult> {
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
      <p style="text-align: center; color: #666; margin: 0 0 20px;">Risk Management Platform</p>

      <h2 style="color: #000;">Two-Factor Authentication Recovery</h2>

      <p>You requested to reset your two-factor authentication. Use the code below to verify your identity:</p>

      <div style="text-align: center; margin: 30px 0;">
        <div style="background-color: #f3f4f6; padding: 20px 40px; border-radius: 8px; display: inline-block;">
          <span style="font-family: monospace; font-size: 32px; letter-spacing: 8px; font-weight: bold; color: #000;">${escapeHtml(code)}</span>
        </div>
      </div>

      <p style="color: #666; font-size: 14px;">This code expires in <strong>10 minutes</strong>.</p>

      <p style="color: #ef4444; font-size: 14px;"><strong>Warning:</strong> If you did not request this, someone may be trying to access your account. Do not share this code with anyone.</p>

      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

      <p style="color: #999; font-size: 12px;">If you didn't request a 2FA reset, you can safely ignore this email. Your authentication settings will remain unchanged.</p>
    </body>
    </html>
  `;

  return sendEmail(email, 'RIFT — Two-Factor Authentication Recovery Code', html);
}
