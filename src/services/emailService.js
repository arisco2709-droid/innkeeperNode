import nodemailer from 'nodemailer';
import { logger } from '../config/logger.js';

let transporter = null;
let usingSimulation = null;

const isPlaceholderSmtpAuth = () => {
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '').trim();
  if (!process.env.SMTP_HOST || !user) return true;
  const placeholderUsers = new Set(['test_user', 'username', 'user', 'changeme']);
  const placeholderPasses = new Set(['test_pass', 'password', 'pass', 'changeme', 'secret']);
  return placeholderUsers.has(user) || placeholderPasses.has(pass);
};

const getTransporter = () => {
  if (!transporter) {
    if (!isPlaceholderSmtpAuth()) {
      usingSimulation = false;
      transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587', 10),
        secure: String(process.env.SMTP_PORT) === '465',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      });
      logger.info(`SMTP ready: ${process.env.SMTP_HOST}:${process.env.SMTP_PORT} as ${process.env.SMTP_USER}`);
    } else {
      usingSimulation = true;
      logger.warn(
        'SMTP credentials look like placeholders (e.g. test_user/test_pass). '
        + 'Emails are simulated only — set real Mailtrap/SMTP values in .env and restart the API.'
      );
      transporter = {
        sendMail: async (options) => {
          const otpMatch = String(options.text || options.html || '').match(/\b(\d{6})\b/);
          logger.info(`[Email Simulation] To: ${options.to} | Subject: ${options.subject}`);
          if (otpMatch) {
            logger.info(`[Email Simulation] OTP for ${options.to}: ${otpMatch[1]}`);
          }
          return { messageId: `simulated-${Date.now()}`, simulated: true };
        }
      };
    }
  }
  return transporter;
};

export const isEmailSimulationMode = () => {
  getTransporter();
  return Boolean(usingSimulation);
};

export const sendEmail = async ({ to, subject, html, text }) => {
  try {
    const client = getTransporter();
    const info = await client.sendMail({
      from: process.env.EMAIL_FROM || '"Nestnn" <noreply@innkeeper.com>',
      to,
      subject,
      text,
      html
    });
    return info;
  } catch (error) {
    logger.error('Failed to send email:', error);
    // Do not throw - fail-safe so business process continues
    return null;
  }
};
