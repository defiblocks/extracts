-- Add FORWARDED value to VaspConversionStatus enum
-- Agent forwarded to exchange but conversion disabled (manual management)
ALTER TYPE "VaspConversionStatus" ADD VALUE IF NOT EXISTS 'FORWARDED' AFTER 'PENDING';
