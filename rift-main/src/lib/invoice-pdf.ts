import PDFDocument from 'pdfkit';
import { prisma } from '@/lib/prisma';

/**
 * Generate an invoice PDF for a PAID settlement batch.
 * Returns the PDF bytes + the invoice number (same as paymentRef — the bank
 * transfer description the merchant used, so content and filename stay in sync).
 *
 * Only PAID batches can be downloaded — this is the merchant's proof of payment.
 */
export async function generateBatchPdf(
  batchId: string,
  merchantId: string,
): Promise<{ buffer: Buffer; invoiceNumber: string }> {
  const batch = await prisma.billingSettlementBatch.findFirst({
    where: { id: batchId, merchantId },
    include: {
      merchant: { select: { businessName: true, email: true, shortCode: true } },
      items: {
        include: {
          billingInvoice: {
            include: {
              lineItems: { orderBy: { createdAt: 'asc' } },
            },
          },
        },
      },
    },
  });

  if (!batch) {
    throw new Error('Batch not found');
  }

  if (batch.status !== 'PAID') {
    throw new Error('Batch is not paid');
  }

  // Flatten all line items across all invoices in the batch
  const allLineItems = batch.items.flatMap((item) =>
    item.billingInvoice.lineItems.map((li) => ({
      ...li,
      invoicePeriodStart: item.billingInvoice.periodStart,
      invoicePeriodEnd: item.billingInvoice.periodEnd,
    })),
  );

  // Period range across all invoices in the batch
  const periodStart = new Date(
    Math.min(...batch.items.map((i) => new Date(i.billingInvoice.periodStart).getTime())),
  );
  const periodEnd = new Date(
    Math.max(...batch.items.map((i) => new Date(i.billingInvoice.periodEnd).getTime())),
  );

  // Invoice number — same as paymentRef (the bank transfer description merchant used).
  // Fallback only for defensive edge cases — PAID batches always have paymentRef.
  const invoiceNumber = batch.paymentRef ?? `INV-LEGACY-${batch.id.slice(-8).toUpperCase()}`;

  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks: Buffer[] = [];

  const buffer = await new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // ─── Header ───
    doc.fontSize(20).font('Helvetica-Bold').text('RIFT', { align: 'left' });
    doc.fontSize(10).font('Helvetica').text('Invoice', { align: 'left' });
    doc.moveDown(0.5);

    // Invoice number + date (right-aligned)
    doc.fontSize(11).font('Helvetica-Bold').text(`Invoice #${invoiceNumber}`, { align: 'right' });
    doc.fontSize(9).font('Helvetica').text(
      `Generated: ${new Date().toLocaleDateString('en-GB', { timeZone: 'UTC' })} UTC`,
      { align: 'right' },
    );
    doc.moveDown(1);

    doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke('#e5e7eb');
    doc.moveDown(0.5);

    // ─── Merchant Info ───
    doc.fontSize(11).font('Helvetica-Bold').text('Billed To');
    doc.fontSize(10).font('Helvetica');
    doc.text(sanitize(batch.merchant.businessName));
    doc.text(sanitize(batch.merchant.email));
    if (batch.merchant.shortCode) {
      doc.text(`Merchant Code: ${batch.merchant.shortCode}`);
    }
    doc.moveDown(1);

    // ─── Payment Details ───
    doc.fontSize(11).font('Helvetica-Bold').text('Payment Details');
    doc.fontSize(10).font('Helvetica');
    doc.text(`Invoice Number: ${invoiceNumber}`);
    doc.text(`Period: ${formatDate(periodStart)} — ${formatDate(periodEnd)}`);
    doc.text(`Currency: ${batch.currency}`);
    doc.text(`Status: PAID`);
    if (batch.paidAt) {
      doc.text(`Paid: ${formatDate(batch.paidAt)}`);
    }
    if (batch.paymentSource) {
      const methodLabel =
        batch.paymentSource === 'automatic'
          ? 'Bank transfer (auto-detected)'
          : 'Manual confirmation';
      doc.text(`Payment Method: ${methodLabel}`);
    }
    if (batch.paymentSource === 'manual' && batch.manualBankRef) {
      doc.text(`Bank Reference: ${sanitize(batch.manualBankRef)}`);
    }
    doc.moveDown(1);

    // ─── Amount Summary ───
    doc.fontSize(11).font('Helvetica-Bold').text('Amount');
    doc.fontSize(10).font('Helvetica');
    doc.text(`Gross Debit: ${Number(batch.grossDebit).toFixed(2)} ${batch.currency}`);
    if (Number(batch.grossCredit) > 0) {
      doc.fillColor('#dc2626').text(`Credit Applied: -${Number(batch.grossCredit).toFixed(2)} ${batch.currency}`);
      doc.fillColor('#111827');
    }
    doc.font('Helvetica-Bold').text(`Net Paid: ${Number(batch.netAmount).toFixed(2)} ${batch.currency}`);
    doc.font('Helvetica');
    doc.moveDown(1);

    // ─── Line Items ───
    if (allLineItems.length > 0) {
      doc.fontSize(11).font('Helvetica-Bold').text('Line Items');
      doc.moveDown(0.3);

      const tableTop = doc.y;
      const col1 = 50; // Type
      const col2 = 130; // Description
      const col3 = 430; // Amount
      const col4 = 500; // Date

      doc.fontSize(9).font('Helvetica-Bold');
      doc.text('Type', col1, tableTop);
      doc.text('Description', col2, tableTop);
      doc.text('Amount', col3, tableTop);
      doc.text('Date', col4, tableTop);
      doc.moveDown(0.3);
      doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke('#e5e7eb');
      doc.moveDown(0.3);

      doc.font('Helvetica').fontSize(9);
      for (const item of allLineItems) {
        const y = doc.y;
        const amount = Number(item.amount);
        const isReversal = item.type.includes('reversal') || amount < 0;
        const typeLabel = isReversal ? 'Reversal' : 'Commission';

        doc.text(typeLabel, col1, y);
        doc.text(sanitize(item.description || '—'), col2, y, { width: 290 });
        doc.fillColor(isReversal ? '#dc2626' : '#111827').text(
          `${amount < 0 ? '-' : ''}${Math.abs(amount).toFixed(4)} ${item.currency}`,
          col3,
          y,
        );
        doc.fillColor('#111827');
        doc.text(formatDate(item.createdAt), col4, y);
        doc.moveDown(0.2);
      }

      doc.moveDown(0.5);
      doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke('#e5e7eb');
      doc.moveDown(0.5);
    }

    // ─── Footer ───
    doc.moveDown(2);
    doc.fontSize(8).font('Helvetica').fillColor('#9ca3af');
    doc.text(
      'This invoice was generated automatically by RIFT platform. Keep for your records.',
      50,
      doc.y,
      { align: 'center' },
    );

    doc.end();
  });

  return { buffer, invoiceNumber };
}

function formatDate(date: Date | string | null): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  // PDFs are generated server-side without request context (no cookie to
  // read). Render dates in UTC so the PDF contents are deterministic
  // regardless of where the server runs or who downloads the file.
  return d.toLocaleDateString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric',
    timeZone: 'UTC',
  });
}

function sanitize(text: string | null | undefined): string {
  if (!text) return '';
  // Strip control characters that could break PDF rendering
  return text.replace(/[\x00-\x1F\x7F]/g, '');
}
