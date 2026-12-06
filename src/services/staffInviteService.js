import crypto from 'crypto';
import { User } from '../models/User.js';
import { Shift } from '../models/Shift.js';
import { isEmailSimulationMode, sendEmail } from './emailService.js';
import { logger } from '../config/logger.js';

const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');

export const generateInviteOtp = () => String(Math.floor(100000 + Math.random() * 900000));

/**
 * Send / refresh staff invitation OTP. Only for users who still must set a password.
 */
export const sendStaffInviteOtp = async (user, { force = false } = {}) => {
  if (!user?._id) return { sent: false, reason: 'missing_user' };
  const fresh = await User.findById(user._id).select('+inviteOtpHash name email mustSetPassword inviteSentAt isActive');
  if (!fresh) return { sent: false, reason: 'missing_user' };
  if (!fresh.mustSetPassword) return { sent: false, reason: 'password_already_set' };

  const recentlySent = fresh.inviteSentAt && (Date.now() - new Date(fresh.inviteSentAt).getTime()) < 60 * 1000;
  if (!force && recentlySent) {
    return { sent: false, reason: 'rate_limited', otp: undefined };
  }

  const otp = generateInviteOtp();
  fresh.inviteOtpHash = hashOtp(otp);
  fresh.inviteOtpExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
  fresh.inviteSentAt = new Date();
  await fresh.save();

  await sendEmail({
    to: fresh.email,
    subject: 'Nestnn staff invitation — your login OTP',
    text: [
      `Hi ${fresh.name || 'there'},`,
      '',
      'You have been invited to Nestnn.',
      `Your one-time login OTP is: ${otp}`,
      '',
      'Use this OTP on the login page to set your password.',
      'This OTP expires in 24 hours.',
      '',
      'If you did not expect this email, ignore it.'
    ].join('\n'),
    html: `
      <p>Hi ${fresh.name || 'there'},</p>
      <p>You have been invited to <strong>Nestnn</strong>.</p>
      <p>Your one-time login OTP is:</p>
      <p style="font-size:28px;font-weight:700;letter-spacing:6px;">${otp}</p>
      <p>Use this OTP on the login page to set your new password. It expires in 24 hours.</p>
    `
  });

  const simulated = isEmailSimulationMode();
  logger.info(`Staff invite OTP ${simulated ? 'simulated' : 'emailed'} to ${fresh.email}`);
  return {
    sent: true,
    email: fresh.email,
    simulated,
    // Dev convenience — never returned in production responses by controllers unless NODE_ENV !== production
    otp: process.env.NODE_ENV !== 'production' ? otp : undefined
  };
};

/** When staff becomes operationally active (first non-cancelled shift), send invite if needed. */
export const maybeInviteStaffAfterActivation = async (userId) => {
  if (!userId) return { sent: false };
  const user = await User.findById(userId);
  if (!user?.mustSetPassword) return { sent: false, reason: 'password_already_set' };

  const shiftCount = await Shift.countDocuments({
    userId,
    status: { $ne: 'cancelled' }
  });
  if (shiftCount < 1) return { sent: false, reason: 'shift_not_configured' };

  return sendStaffInviteOtp(user, { force: false });
};

export const verifyStaffInviteOtp = async (email, otp) => {
  const user = await User.findOne({ email: String(email || '').trim().toLowerCase() })
    .select('+inviteOtpHash +password');
  if (!user || !user.mustSetPassword) {
    return { ok: false, message: 'No pending invitation for this email.' };
  }
  if (!user.inviteOtpHash || !user.inviteOtpExpires || user.inviteOtpExpires < new Date()) {
    return { ok: false, message: 'OTP expired. Ask your admin to resend the invitation.' };
  }
  if (hashOtp(otp) !== user.inviteOtpHash) {
    return { ok: false, message: 'Invalid OTP.' };
  }

  const setPasswordToken = crypto.randomBytes(24).toString('hex');
  user.resetPasswordToken = crypto.createHash('sha256').update(setPasswordToken).digest('hex');
  user.resetPasswordExpires = new Date(Date.now() + 30 * 60 * 1000);
  user.inviteOtpHash = undefined;
  user.inviteOtpExpires = undefined;
  await user.save();

  return { ok: true, user, setPasswordToken };
};