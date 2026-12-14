import dayjs from 'dayjs';
import {
  User, StaffProfile, Shift, Attendance,
  SalaryRecord, Expense, LeaveRequest, SalaryAdvance, Hotel,
  StaffSalary, StaffTaxConfig
} from '../models/index.js';
import { getLeaveAttendanceForDate } from './leaveController.js';
import { HOTEL_STAFF_ROLES, ROLES } from '../config/constants.js';
import { generateReference } from '../utils/reference.js';
import { logAudit } from '../services/auditService.js';
import { notifyHotelOperations } from '../services/notificationService.js';
import { syncStaffSalaryFromProfile } from '../services/payroll/staffSalarySync.js';
import { computeProfessionTax } from '../services/payroll/payrollFormulas.js';
import { maybeInviteStaffAfterActivation, sendStaffInviteOtp } from '../services/staffInviteService.js';
import crypto from 'crypto';
import { getHotelLocalDate, getHotelLocalTime } from '../utils/reservationDates.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Worked hours from punch times. Supports overnight (checkout before check-in clock). */
const calcHours = (checkInTime, checkOutTime) => {
  if (!checkInTime || !checkOutTime) return 0;
  const inMins = timeToMinutes(checkInTime);
  const outMins = timeToMinutes(checkOutTime);
  if (inMins == null || outMins == null) return 0;
  let diff = outMins - inMins;
  if (diff < 0) diff += 24 * 60; // overnight shift
  return Math.round((diff / 60) * 100) / 100;
};

const timeToMinutes = (hhmm) => {
  const match = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 23 || minutes > 59) return null;
  return (hours * 60) + minutes;
};

const resolveHotelTimezone = async (hotelId, fallbackHotel) => {
  if (fallbackHotel?.timezone) return fallbackHotel.timezone;
  const hotel = await Hotel.findById(hotelId).select('timezone').lean();
  return hotel?.timezone || 'UTC';
};

const resolvePunchClock = async (hotelId, at = new Date(), fallbackHotel) => {
  const timezone = await resolveHotelTimezone(hotelId, fallbackHotel);
  const dateOnly = getHotelLocalDate(timezone, at);
  return {
    timezone,
    timestamp: at,
    time: getHotelLocalTime(timezone, at),
    attendanceDate: new Date(`${dateOnly}T00:00:00.000Z`)
  };
};

const formatLateDuration = (lateMinutes = 0) => {
  const total = Math.max(0, Math.round(Number(lateMinutes) || 0));
  if (!total) return '';
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours && minutes) return `${hours}h ${minutes}m`;
  if (hours) return `${hours}h`;
  return `${minutes}m`;
};

const resolveStaffShift = async (hotelId, userId, date) => {
  const shifts = await Shift.find({
    hotelId,
    userId,
    status: { $ne: 'cancelled' }
  }).sort({ createdAt: -1 }).lean();

  const target = dayjs(date);
  const dayKey = target.format('YYYY-MM-DD');
  const weekday = target.day(); // 0=Sun … 6=Sat

  const weekdayShift = shifts.find((shift) => (
    !shift.isGeneral
    && Array.isArray(shift.weekdays)
    && shift.weekdays.includes(weekday)
  ));
  if (weekdayShift) return weekdayShift;

  const legacyDateShift = shifts.find((shift) => (
    !shift.isGeneral
    && shift.shiftDate
    && dayjs(shift.shiftDate).format('YYYY-MM-DD') === dayKey
  ));
  if (legacyDateShift) return legacyDateShift;

  return shifts.find((shift) => shift.isGeneral) || null;
};

/** Early or exactly on shift start → present (actual early time kept). 1+ min after start → late. */
const evaluateCheckInLateness = (checkInTime, shiftStartTime) => {
  if (!shiftStartTime) {
    return { status: 'present', lateMinutes: 0, scheduledStartTime: '' };
  }
  const checkMinutes = timeToMinutes(checkInTime);
  const startMinutes = timeToMinutes(shiftStartTime);
  if (checkMinutes == null || startMinutes == null) {
    return { status: 'present', lateMinutes: 0, scheduledStartTime: shiftStartTime };
  }
  // On time or early — allow and keep the real punch time
  if (checkMinutes <= startMinutes) {
    return { status: 'present', lateMinutes: 0, scheduledStartTime: shiftStartTime };
  }
  // Even 1 minute past shift start counts as late
  return {
    status: 'late',
    lateMinutes: checkMinutes - startMinutes,
    scheduledStartTime: shiftStartTime
  };
};

const applyAttendanceLateness = async ({
  hotelId,
  userId,
  date,
  checkInTime,
  status
}) => {
  if (!checkInTime || ['absent', 'on_leave'].includes(status)) {
    return {
      status: status || 'present',
      lateMinutes: 0,
      scheduledStartTime: ''
    };
  }

  const shift = await resolveStaffShift(hotelId, userId, date);
  const lateness = evaluateCheckInLateness(checkInTime, shift?.startTime);
  if (status === 'half_day') {
    return {
      status: 'half_day',
      lateMinutes: lateness.lateMinutes,
      scheduledStartTime: lateness.scheduledStartTime
    };
  }
  return lateness;
};

/**
 * Early checkout vs shift end → half_day (even 1 minute before end).
 * On/after end (including late checkout) → full day OK.
 */
const isEarlyCheckout = (checkOutTime, startTime, endTime) => {
  const out = timeToMinutes(checkOutTime);
  const start = timeToMinutes(startTime);
  const end = timeToMinutes(endTime);
  if (out == null || end == null) return false;
  if (start != null && end < start) {
    // Overnight shift: completed when checkout is in [end, start) morning window.
    return !(out >= end && out < start);
  }
  // Strict: 1 minute before shift end is early → half day
  return out < end;
};

const evaluateAttendanceStatus = async ({
  hotelId,
  userId,
  date,
  checkInTime,
  checkOutTime,
  forcedStatus
}) => {
  if (['absent', 'on_leave'].includes(forcedStatus)) {
    return {
      status: forcedStatus,
      lateMinutes: 0,
      scheduledStartTime: '',
      scheduledEndTime: ''
    };
  }

  // No clock times → leave (unless admin forced another status already handled)
  if (!checkInTime && !checkOutTime) {
    return {
      status: 'on_leave',
      lateMinutes: 0,
      scheduledStartTime: '',
      scheduledEndTime: ''
    };
  }

  const shift = await resolveStaffShift(hotelId, userId, date);
  const lateness = evaluateCheckInLateness(checkInTime, shift?.startTime);

  if (forcedStatus === 'half_day') {
    return {
      status: 'half_day',
      lateMinutes: lateness.lateMinutes,
      scheduledStartTime: lateness.scheduledStartTime,
      scheduledEndTime: shift?.endTime || ''
    };
  }

  if (checkOutTime && shift?.endTime && isEarlyCheckout(checkOutTime, shift.startTime, shift.endTime)) {
    return {
      status: 'half_day',
      lateMinutes: lateness.lateMinutes,
      scheduledStartTime: lateness.scheduledStartTime,
      scheduledEndTime: shift.endTime
    };
  }

  if (forcedStatus === 'late') {
    return {
      status: 'late',
      lateMinutes: Math.max(lateness.lateMinutes, 1),
      scheduledStartTime: lateness.scheduledStartTime || shift?.startTime || '',
      scheduledEndTime: shift?.endTime || ''
    };
  }

  if (checkInTime && !checkOutTime) {
    return {
      ...lateness,
      scheduledEndTime: shift?.endTime || ''
    };
  }

  return {
    status: lateness.lateMinutes > 0 ? 'late' : 'present',
    lateMinutes: lateness.lateMinutes,
    scheduledStartTime: lateness.scheduledStartTime,
    scheduledEndTime: shift?.endTime || ''
  };
};

const assertStaffEligibleForAttendance = async (hotelId, userId, date = new Date()) => {
  const profile = await StaffProfile.findOne({ hotelId, userId });
  if (!profile) {
    return { ok: false, status: 404, message: 'Staff profile not found.' };
  }
  if (profile.status !== 'active') {
    return {
      ok: false,
      status: 400,
      message: 'Staff must be active before attendance can be marked. Activate the profile after assigning a shift.'
    };
  }
    const user = await User.findById(userId).select('isActive mustSetPassword');
    if (!user || user.mustSetPassword || user.isActive === false) {
      return {
        ok: false,
        status: 400,
        message: 'Staff can be marked only after they accept the invitation and set a password.'
      };
    }
    const shift = await resolveStaffShift(hotelId, userId, date);
    if (!shift) {
      return {
        ok: false,
        status: 400,
        message: 'Assign a shift first. Attendance is available only after a shift is configured.'
      };
    }
    return { ok: true, profile, shift };
};

const getLeaveAdjustedAttendanceCounts = async (hotelId, userId, records, start, end) => {
  let absent = records.filter((record) => record.status === 'absent').length;
  let onLeave = records.filter((record) => record.status === 'on_leave').length;
  const recordsByDate = new Map(records.map((record) => [dayjs(record.date).format('YYYY-MM-DD'), record]));
  const leaveRequests = await LeaveRequest.find({
    hotelId,
    userId,
    status: 'approved',
    startDate: { $lte: end },
    endDate: { $gte: start }
  }).select('startDate endDate').lean();
  const approvedDates = new Set();

  for (const leave of leaveRequests) {
    let date = dayjs(leave.startDate).isBefore(start, 'day') ? dayjs(start) : dayjs(leave.startDate);
    const lastDate = dayjs(leave.endDate).isAfter(end, 'day') ? dayjs(end) : dayjs(leave.endDate);
    while (!date.isAfter(lastDate, 'day')) {
      approvedDates.add(date.format('YYYY-MM-DD'));
      date = date.add(1, 'day');
    }
  }

  for (const date of approvedDates) {
    const record = recordsByDate.get(date);
    if (record && ['present', 'late', 'half_day'].includes(record.status)) continue;
    if (record?.status === 'on_leave') continue;
    if (record?.status === 'absent') absent -= 1;
    onLeave += 1;
  }

  return { absent, onLeave };
};

// ─── Staff Directory ───────────────────────────────────────────────────────────
export const getStaff = async (req, res, next) => {
  try {
    const { department, status, search } = req.query;
    const filter = { hotelId: req.hotelId };
    if (department && department !== 'all') filter.department = department;
    if (status && status !== 'all') filter.status = status;

    let staff = await StaffProfile.find(filter)
      .populate('userId', 'name email role phone isActive mustSetPassword inviteSentAt')
      .sort({ createdAt: -1 });

    if (search) {
      const q = search.toLowerCase();
      staff = staff.filter(
        (s) =>
          s.userId?.name?.toLowerCase().includes(q) ||
          s.userId?.email?.toLowerCase().includes(q) ||
          s.employeeId?.toLowerCase().includes(q)
      );
    }

    const shiftUserIds = new Set(
      (await Shift.distinct('userId', {
        hotelId: req.hotelId,
        status: { $ne: 'cancelled' }
      })).map(String)
    );

    const data = staff.map((profile) => {
      const row = profile.toObject();
      const user = profile.userId;
      const shiftConfigured = shiftUserIds.has(String(user?._id || profile.userId));
      const invitePending = Boolean(user?.mustSetPassword);
      const loginActive = user?.isActive === true;
      let onboardingStatus = profile.status || 'active';
      if (!shiftConfigured) onboardingStatus = 'shift_not_configured';
      else if (invitePending) onboardingStatus = 'invite_pending';
      else if (!loginActive) onboardingStatus = 'inactive';

      row.shiftConfigured = shiftConfigured;
      row.invitePending = invitePending;
      row.onboardingStatus = onboardingStatus;
      return row;
    });

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const getStaffAssignees = async (req, res, next) => {
  try {
    const allowedRoles = HOTEL_STAFF_ROLES;
    const requestedRoles = String(req.query.roles || '')
      .split(',')
      .map((role) => role.trim())
      .filter(Boolean);
    if (requestedRoles.some((role) => !allowedRoles.includes(role))) {
      return res.status(400).json({ success: false, message: 'One or more staff roles are invalid.' });
    }

    const profiles = await StaffProfile.find({ hotelId: req.hotelId })
      .populate('userId', 'name role isActive')
      .sort({ createdAt: -1 });
    const staff = profiles
      .filter(({ userId }) => (
        userId?.isActive && (!requestedRoles.length || requestedRoles.includes(userId.role))
      ))
      .map(({ userId, department, designation }) => ({
        userId: { _id: userId._id, name: userId.name, role: userId.role, isActive: userId.isActive },
        department,
        designation
      }));

    res.json({ success: true, data: staff });
  } catch (error) {
    next(error);
  }
};

const STAFF_DEPARTMENTS = [
  { name: 'Front Desk', code: 'front_desk' },
  { name: 'Housekeeping', code: 'housekeeping' },
  { name: 'Restaurant', code: 'restaurant' },
  { name: 'Maintenance', code: 'maintenance' },
  { name: 'Management', code: 'management' },
  { name: 'Accounts', code: 'accounts' },
  { name: 'Security', code: 'security' }
];

export const getStaffDepartments = async (req, res, next) => {
  try {
    res.json({ success: true, data: STAFF_DEPARTMENTS });
  } catch (err) {
    next(err);
  }
};

export const getStaffDesignations = async (req, res, next) => {
  try {
    const designations = await StaffProfile.distinct('designation', {
      hotelId: req.hotelId,
      designation: { $nin: [null, ''] }
    });
    const data = designations
      .map((name) => String(name || '').trim())
      .filter(Boolean)
      .sort((left, right) => left.localeCompare(right))
      .map((name) => ({ name }));
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const getStaffById = async (req, res, next) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(String(req.params.id || ''))) {
      return res.status(400).json({ success: false, message: 'Choose a valid staff profile.' });
    }
    const profile = await StaffProfile.findOne({ _id: req.params.id, hotelId: req.hotelId })
      .populate('userId', 'name email role phone isActive');
    if (!profile) return res.status(404).json({ success: false, message: 'Staff profile not found.' });

    // Last 3 salary records
    const salaryHistory = await SalaryRecord.find({ staffProfileId: profile._id, hotelId: req.hotelId })
      .sort({ month: -1 })
      .limit(3);

    // Attendance this month
    const monthStart = dayjs().startOf('month').toDate();
    const monthEnd   = dayjs().endOf('month').toDate();
    const thisMonthAttendance = await Attendance.find({
      hotelId: req.hotelId,
      userId:  profile.userId,
      date:    { $gte: monthStart, $lte: monthEnd }
    });

    res.json({ success: true, data: { profile, salaryHistory, thisMonthAttendance } });
  } catch (err) {
    next(err);
  }
};

export const createStaff = async (req, res, next) => {
  try {
    const { name, email, role, phone, employeeId, department, designation, salary, joiningDate } = req.body;

    const existingUser = await User.findOne({ email: email.toLowerCase() });
    if (existingUser) {
      return res.status(409).json({ success: false, message: 'A user with this email already exists.' });
    }

    // Admin does not set a password — staff sets one after invite OTP once they become active (shift assigned).
    const user = await User.create({
      name,
      email: email.toLowerCase(),
      password: crypto.randomBytes(24).toString('hex'),
      role: role || ROLES.RECEPTIONIST,
      hotelId: req.hotelId,
      propertyId: req.propertyId,
      phone: phone || '',
      isActive: false,
      mustSetPassword: true,
      isEmailVerified: true
    });

    const profile = await StaffProfile.create({
      hotelId: req.hotelId,
      userId: user._id,
      employeeId: employeeId || `EMP-${Date.now().toString().slice(-5)}`,
      department: department || 'front_desk',
      designation: designation || 'Staff Member',
      salary: Number(salary || 0),
      basicSalary: Number(req.body.basicSalary || salary || 0),
      allowances: Number(req.body.allowances || 0),
      fixedDeductions: Number(req.body.fixedDeductions || 0),
      joiningDate: joiningDate || new Date()
    });

    await syncStaffSalaryFromProfile(profile, { hotelId: req.hotelId });

    await logAudit({
      hotelId: req.hotelId,
      action: 'STAFF_CREATED',
      entity: 'StaffProfile',
      entityId: profile._id,
      details: { name, employeeId: profile.employeeId, department },
      req
    });
    await notifyHotelOperations({
      hotelId: req.hotelId,
      title: 'Employee onboarded',
      message: 'A new employee was added to the hotel team.',
      module: 'staff',
      eventType: 'employee_created',
      relatedRecordId: profile._id,
      link: '/staff',
      eventId: `employee-created:${profile._id}`
    });

    res.status(201).json({
      success: true,
      message: `${name} onboarded successfully.`,
      data: { user: { _id: user._id, name: user.name, email: user.email, role: user.role }, profile }
    });
  } catch (err) {
    next(err);
  }
};

export const updateStaff = async (req, res, next) => {
  try {
    const { name, phone, designation, department, salary, status, basicSalary, allowances, fixedDeductions } = req.body;

    const profile = await StaffProfile.findOne({ _id: req.params.id, hotelId: req.hotelId });
    if (!profile) return res.status(404).json({ success: false, message: 'Staff profile not found.' });

    if (designation !== undefined) profile.designation = designation;
    if (department  !== undefined) profile.department  = department;
    if (salary      !== undefined) profile.salary      = Number(salary);
    if (basicSalary !== undefined) profile.basicSalary = Number(basicSalary);
    if (allowances  !== undefined) profile.allowances  = Number(allowances);
    if (fixedDeductions !== undefined) profile.fixedDeductions = Number(fixedDeductions);
    if (status !== undefined) {
      const allowedStatuses = ['active', 'on_leave', 'terminated'];
      profile.status = allowedStatuses.includes(status)
        ? status
        : (['inactive', 'resigned'].includes(status) ? 'terminated' : profile.status);
    }
    await profile.save();

    // Update user record too
    if (name !== undefined || phone !== undefined) {
      await User.findByIdAndUpdate(profile.userId, {
        ...(name  !== undefined && { name }),
        ...(phone !== undefined && { phone })
      });
    }

    const payChanged = [salary, basicSalary, allowances, status].some((value) => value !== undefined);
    if (payChanged) {
      await syncStaffSalaryFromProfile(profile, { hotelId: req.hotelId, overwritePay: true });
    } else {
      await syncStaffSalaryFromProfile(profile, { hotelId: req.hotelId, overwritePay: false });
    }

    let invite = null;
    if (status !== undefined && profile.status === 'active') {
      invite = await maybeInviteStaffAfterActivation(profile.userId);
    }

    res.json({
      success: true,
      message: invite?.sent
        ? 'Staff profile updated. Invitation OTP emailed to the staff member.'
        : 'Staff profile updated.',
      data: profile,
      invite: invite?.sent
        ? { sent: true, ...(invite.otp ? { devOtp: invite.otp } : {}) }
        : undefined
    });
  } catch (err) {
    next(err);
  }
};

// ─── Shifts ───────────────────────────────────────────────────────────────────
export const getShifts = async (req, res, next) => {
  try {
    const { userId, startDate, endDate } = req.query;
    const filter = { hotelId: req.hotelId, status: { $ne: 'cancelled' } };
    if (userId) filter.userId = userId;
    if (startDate && endDate) {
      filter.$or = [
        { isGeneral: true },
        { weekdays: { $exists: true, $ne: [] } },
        {
          isGeneral: { $ne: true },
          shiftDate: {
            $gte: dayjs(startDate).startOf('day').toDate(),
            $lte: dayjs(endDate).endOf('day').toDate()
          }
        }
      ];
    }

    const shifts = await Shift.find(filter)
      .populate('userId', 'name role')
      .sort({ isGeneral: -1, createdAt: -1 });

    res.json({ success: true, data: shifts });
  } catch (err) {
    next(err);
  }
};

export const createShift = async (req, res, next) => {
  try {
    const isGeneral = Boolean(req.body.isGeneral);
    if (!req.body.userId) {
      return res.status(400).json({ success: false, message: 'Staff member is required.' });
    }
    if (!req.body.startTime || !req.body.endTime) {
      return res.status(400).json({ success: false, message: 'Start and end time are required.' });
    }

    const weekdays = [...new Set(
      (Array.isArray(req.body.weekdays) ? req.body.weekdays : [])
        .map((day) => Number(day))
        .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    )].sort((a, b) => a - b);

    if (!isGeneral && weekdays.length < 1 && !req.body.shiftDate) {
      return res.status(400).json({
        success: false,
        message: 'Select at least one weekday for a specific shift.'
      });
    }

    const payload = {
      hotelId: req.hotelId,
      propertyId: req.propertyId,
      userId: req.body.userId,
      shiftType: req.body.shiftType || 'general',
      startTime: req.body.startTime,
      endTime: req.body.endTime,
      notes: req.body.notes || '',
      isGeneral,
      status: 'scheduled'
    };

    if (isGeneral) {
      payload.weekdays = [0, 1, 2, 3, 4, 5, 6];
      await Shift.updateMany(
        {
          hotelId: req.hotelId,
          userId: payload.userId,
          isGeneral: true,
          status: { $ne: 'cancelled' }
        },
        { $set: { status: 'cancelled' } }
      );
    } else if (weekdays.length) {
      payload.weekdays = weekdays;
      // Replace overlapping weekday-specific shifts for this staff member
      await Shift.updateMany(
        {
          hotelId: req.hotelId,
          userId: payload.userId,
          isGeneral: { $ne: true },
          status: { $ne: 'cancelled' },
          weekdays: { $in: weekdays }
        },
        { $set: { status: 'cancelled' } }
      );
    } else {
      // Legacy one-off calendar date support
      payload.shiftDate = dayjs(req.body.shiftDate).startOf('day').toDate();
    }

    const shift = await Shift.create(payload);

    let generalShift = null;
    const remainingWeekdays = [0, 1, 2, 3, 4, 5, 6].filter((day) => !weekdays.includes(day));
    const wantsGeneralForRemaining = !isGeneral
      && weekdays.length > 0
      && remainingWeekdays.length > 0
      && Boolean(req.body.fillGeneralForRemaining);
    if (wantsGeneralForRemaining) {
      const generalStartTime = req.body.generalStartTime || req.body.startTime;
      const generalEndTime = req.body.generalEndTime || req.body.endTime;
      if (!generalStartTime || !generalEndTime) {
        return res.status(400).json({
          success: false,
          message: 'Set general start and end time for the remaining weekdays.'
        });
      }
      await Shift.updateMany(
        {
          hotelId: req.hotelId,
          userId: payload.userId,
          isGeneral: true,
          status: { $ne: 'cancelled' }
        },
        { $set: { status: 'cancelled' } }
      );
      generalShift = await Shift.create({
        hotelId: req.hotelId,
        propertyId: req.propertyId,
        userId: payload.userId,
        shiftType: 'general',
        startTime: generalStartTime,
        endTime: generalEndTime,
        notes: req.body.generalNotes || 'Auto general for unselected weekdays',
        isGeneral: true,
        weekdays: [0, 1, 2, 3, 4, 5, 6],
        status: 'scheduled'
      });
    }

    const invite = await maybeInviteStaffAfterActivation(shift.userId);
    res.status(201).json({
      success: true,
      data: shift,
      generalShift,
      invite: invite.sent
        ? {
          sent: true,
          simulated: Boolean(invite.simulated),
          message: invite.simulated
            ? 'Invite OTP generated (SMTP is in simulation mode — check server log / Dev OTP).'
            : 'Invitation OTP emailed to the staff member.',
          ...(invite.otp ? { devOtp: invite.otp } : {})
        }
        : { sent: false, reason: invite.reason }
    });
  } catch (err) {
    next(err);
  }
};

export const resendStaffInvite = async (req, res, next) => {
  try {
    const profile = await StaffProfile.findOne({ _id: req.params.id, hotelId: req.hotelId });
    if (!profile) return res.status(404).json({ success: false, message: 'Staff profile not found.' });

    const shiftCount = await Shift.countDocuments({
      hotelId: req.hotelId,
      userId: profile.userId,
      status: { $ne: 'cancelled' }
    });
    if (shiftCount < 1) {
      return res.status(400).json({
        success: false,
        message: 'Assign a shift first. Invitation is sent only after the staff becomes active.'
      });
    }

    const user = await User.findById(profile.userId);
    if (!user) return res.status(404).json({ success: false, message: 'Staff user not found.' });
    if (!user.mustSetPassword) {
      return res.status(400).json({ success: false, message: 'This staff member already set a password.' });
    }

    const invite = await sendStaffInviteOtp(user, { force: true });
    res.json({
      success: true,
      message: invite.simulated
        ? `Invite OTP generated for ${user.email} (SMTP simulation — use Dev OTP / server log).`
        : `Invitation OTP sent to ${user.email}.`,
      data: {
        simulated: Boolean(invite.simulated),
        ...(invite.otp ? { devOtp: invite.otp } : {})
      }
    });
  } catch (err) {
    next(err);
  }
};

export const updateShift = async (req, res, next) => {
  try {
    const shift = await Shift.findOne({ _id: req.params.id, hotelId: req.hotelId });
    if (!shift) return res.status(404).json({ success: false, message: 'Shift not found.' });

    const isGeneral = req.body.isGeneral !== undefined ? Boolean(req.body.isGeneral) : Boolean(shift.isGeneral);
    const startTime = req.body.startTime || shift.startTime;
    const endTime = req.body.endTime || shift.endTime;
    if (!startTime || !endTime) {
      return res.status(400).json({ success: false, message: 'Start and end time are required.' });
    }

    const weekdays = [...new Set(
      (Array.isArray(req.body.weekdays) ? req.body.weekdays : (shift.weekdays || []))
        .map((day) => Number(day))
        .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    )].sort((a, b) => a - b);

    if (!isGeneral && weekdays.length < 1 && !shift.shiftDate && !req.body.shiftDate) {
      return res.status(400).json({
        success: false,
        message: 'Select at least one weekday for a specific shift.'
      });
    }

    shift.isGeneral = isGeneral;
    shift.startTime = startTime;
    shift.endTime = endTime;
    if (req.body.notes !== undefined) shift.notes = req.body.notes;
    if (req.body.shiftType) shift.shiftType = req.body.shiftType;
    if (['scheduled', 'completed', 'absent', 'cancelled'].includes(req.body.status)) {
      shift.status = req.body.status;
    }
    if (req.body.shiftDate) {
      shift.shiftDate = dayjs(req.body.shiftDate).startOf('day').toDate();
    }

    if (isGeneral) {
      shift.weekdays = [0, 1, 2, 3, 4, 5, 6];
      await Shift.updateMany(
        {
          hotelId: req.hotelId,
          userId: shift.userId,
          isGeneral: true,
          status: { $ne: 'cancelled' },
          _id: { $ne: shift._id }
        },
        { $set: { status: 'cancelled' } }
      );
    } else if (weekdays.length) {
      shift.weekdays = weekdays;
      await Shift.updateMany(
        {
          hotelId: req.hotelId,
          userId: shift.userId,
          isGeneral: { $ne: true },
          status: { $ne: 'cancelled' },
          _id: { $ne: shift._id },
          weekdays: { $in: weekdays }
        },
        { $set: { status: 'cancelled' } }
      );
    }

    await shift.save();
    const updated = await Shift.findById(shift._id).populate('userId', 'name role');
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
};

// ─── Attendance ───────────────────────────────────────────────────────────────
export const getAttendance = async (req, res, next) => {
  try {
    const { userId, startDate, endDate, status, page = 1, limit = 50 } = req.query;
    const filter = { hotelId: req.hotelId };

    if (userId)  filter.userId = userId;
    if (status && status !== 'all' && status !== 'on_leave') filter.status = status;
    if (startDate && endDate) {
      filter.date = {
        $gte: dayjs(startDate).startOf('day').toDate(),
        $lte: dayjs(endDate).endOf('day').toDate()
      };
    }

    const skip  = (parseInt(page) - 1) * parseInt(limit);
    const total = await Attendance.countDocuments(filter);
    const records = await Attendance.find(filter)
      .populate('userId', 'name email role')
      .sort({ date: -1 })
      .skip(skip)
      .limit(parseInt(limit));
    const rangeStart = startDate || records.at(-1)?.date || new Date();
    const rangeEnd = endDate || records[0]?.date || rangeStart;
    const leaveFilter = {
      hotelId: req.hotelId,
      status: 'approved',
      startDate: { $lte: dayjs(rangeEnd).endOf('day').toDate() },
      endDate: { $gte: dayjs(rangeStart).startOf('day').toDate() }
    };
    if (userId) leaveFilter.userId = userId;
    const approvedLeaves = await LeaveRequest.find(leaveFilter)
      .populate('userId', 'name email role')
      .lean();
    const attendanceByDate = new Map(records.map((record) => [
      `${String(record.userId?._id || record.userId)}:${dayjs(record.date).format('YYYY-MM-DD')}`,
      record
    ]));
    for (const leave of approvedLeaves) {
      let date = dayjs(leave.startDate).isBefore(rangeStart, 'day') ? dayjs(rangeStart) : dayjs(leave.startDate);
      const lastDate = dayjs(leave.endDate).isAfter(rangeEnd, 'day') ? dayjs(rangeEnd) : dayjs(leave.endDate);
      while (!date.isAfter(lastDate, 'day')) {
        const key = `${String(leave.userId?._id)}:${date.format('YYYY-MM-DD')}`;
        const existing = attendanceByDate.get(key);
        if (existing && !['absent', 'on_leave'].includes(existing.status)) {
          date = date.add(1, 'day');
          continue;
        }
        attendanceByDate.set(key, {
          ...(existing?.toObject ? existing.toObject() : existing || {}),
          _id: existing?._id || `leave-${key}`,
          userId: leave.userId,
          date: date.toDate(),
          checkInTime: '',
          checkOutTime: '',
          workingHours: 0,
          status: 'on_leave',
          notes: `Approved leave: ${leave.leaveType}`
        });
        date = date.add(1, 'day');
      }
    }
    const attendanceWithLeave = [...attendanceByDate.values()]
      .filter((record) => !status || status === 'all' || record.status === status)
      .sort((a, b) => dayjs(b.date).valueOf() - dayjs(a.date).valueOf());

    res.json({
      success: true,
      data: {
        attendance: attendanceWithLeave,
        pagination: {
          total: status === 'on_leave' ? attendanceWithLeave.length : total,
          page: parseInt(page),
          pages: Math.ceil((status === 'on_leave' ? attendanceWithLeave.length : total) / parseInt(limit))
        }
      }
    });
  } catch (err) {
    next(err);
  }
};

export const recordAttendance = async (req, res, next) => {
  try {
    const { userId, date, checkInTime, checkOutTime, status, notes } = req.body;
    const attendanceUserId = userId || req.user._id;
    const employee = await User.findOne({ _id: attendanceUserId, hotelId: req.hotelId, role: { $ne: ROLES.GUEST } });
    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found for this hotel.' });
    }

    const attendanceDate = dayjs(date || new Date()).startOf('day').toDate();
    const approvedLeave = await getLeaveAttendanceForDate(req.hotelId, [attendanceUserId], attendanceDate);
    const leaveType = approvedLeave.get(String(attendanceUserId));
    if (leaveType) {
      return res.status(200).json({
        success: true,
        message: 'Attendance is represented as approved leave for this date.',
        data: {
          userId: attendanceUserId,
          date: attendanceDate,
          checkInTime: '',
          checkOutTime: '',
          workingHours: 0,
          lateMinutes: 0,
          scheduledStartTime: '',
          status: 'on_leave',
          notes: `Approved leave: ${leaveType}`
        }
      });
    }

    const requestedStatus = status || 'present';
    if (!['absent', 'on_leave'].includes(requestedStatus)) {
      const eligibility = await assertStaffEligibleForAttendance(
        req.hotelId,
        attendanceUserId,
        attendanceDate
      );
      if (!eligibility.ok) {
        return res.status(eligibility.status).json({ success: false, message: eligibility.message });
      }
    }

    const resolvedCheckIn = ['absent', 'on_leave'].includes(requestedStatus)
      ? ''
      : (checkInTime || '');
    const resolvedCheckOut = ['absent', 'on_leave'].includes(requestedStatus)
      ? ''
      : (checkOutTime || '');
    const evaluated = await evaluateAttendanceStatus({
      hotelId: req.hotelId,
      userId: attendanceUserId,
      date: attendanceDate,
      checkInTime: resolvedCheckIn,
      checkOutTime: resolvedCheckOut,
      forcedStatus: ['absent', 'on_leave', 'half_day', 'late'].includes(requestedStatus)
        ? requestedStatus
        : undefined
    });
    const attendanceStatus = evaluated.status;
    const workingHours = (resolvedCheckIn && resolvedCheckOut)
      ? calcHours(resolvedCheckIn, resolvedCheckOut)
      : 0;

    // Upsert — if record for this user+date already exists, update it
    const record = await Attendance.findOneAndUpdate(
      { hotelId: req.hotelId, userId: attendanceUserId, date: attendanceDate },
      {
        hotelId: req.hotelId,
        userId:  attendanceUserId,
        date:    attendanceDate,
        checkInTime:  resolvedCheckIn,
        checkOutTime: resolvedCheckOut,
        workingHours,
        scheduledStartTime: evaluated.scheduledStartTime,
        lateMinutes: evaluated.lateMinutes,
        status:  attendanceStatus,
        notes:   notes || ''
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await logAudit({
      hotelId: req.hotelId,
      action: 'RECORD_ATTENDANCE',
      entity: 'Attendance',
      entityId: record._id,
      details: {
        userId: String(attendanceUserId),
        date: attendanceDate,
        status: attendanceStatus,
        lateMinutes: evaluated.lateMinutes
      },
      req
    });
    res.status(201).json({ success: true, data: record });
  } catch (err) {
    next(err);
  }
};

export const updateAttendance = async (req, res, next) => {
  try {
    const existing = await Attendance.findOne({ _id: req.params.id, hotelId: req.hotelId });
    if (!existing) return res.status(404).json({ success: false, message: 'Attendance record not found.' });

    const approvedLeave = await getLeaveAttendanceForDate(req.hotelId, [existing.userId], existing.date);
    const leaveType = approvedLeave.get(String(existing.userId));
    if (leaveType) {
      return res.status(409).json({
        success: false,
        message: 'Attendance cannot be edited while approved leave covers this date.'
      });
    }
    const updates = { ...req.body };
    const nextCheckIn = updates.checkInTime !== undefined ? updates.checkInTime : existing.checkInTime;
    const nextStatus = updates.status !== undefined ? updates.status : existing.status;
    const nextCheckOut = updates.checkOutTime !== undefined ? updates.checkOutTime : existing.checkOutTime;

    if (
      updates.checkInTime !== undefined
      || updates.checkOutTime !== undefined
      || updates.status !== undefined
    ) {
      const evaluated = await evaluateAttendanceStatus({
        hotelId: req.hotelId,
        userId: existing.userId,
        date: existing.date,
        checkInTime: nextCheckIn,
        checkOutTime: nextCheckOut,
        forcedStatus: ['absent', 'on_leave', 'half_day', 'late'].includes(nextStatus)
          ? nextStatus
          : undefined
      });
      updates.scheduledStartTime = evaluated.scheduledStartTime;
      updates.lateMinutes = evaluated.lateMinutes;
      if (!['absent', 'on_leave'].includes(nextStatus) || updates.status === undefined) {
        updates.status = evaluated.status;
      }
      if (['absent', 'on_leave'].includes(updates.status)) {
        updates.lateMinutes = 0;
        updates.scheduledStartTime = '';
        updates.workingHours = 0;
        if (updates.status === 'on_leave' || updates.status === 'absent') {
          if (updates.checkInTime === undefined && !nextCheckIn) updates.checkInTime = '';
          if (updates.checkOutTime === undefined && !nextCheckOut) updates.checkOutTime = '';
        }
      } else {
        // Hours only when both punches exist
        updates.workingHours = (nextCheckIn && nextCheckOut)
          ? calcHours(nextCheckIn, nextCheckOut)
          : 0;
      }
    }

    const record = await Attendance.findOneAndUpdate(
      { _id: req.params.id, hotelId: req.hotelId },
      { $set: updates },
      { new: true, runValidators: true }
    ).populate('userId', 'name email');

    await logAudit({
      hotelId: req.hotelId,
      action: 'UPDATE_ATTENDANCE',
      entity: 'Attendance',
      entityId: record._id,
      details: { changes: updates },
      req
    });
    res.json({ success: true, data: record });
  } catch (err) {
    next(err);
  }
};

/**
 * Bulk mark attendance for all staff on a given date
 */
export const bulkMarkAttendance = async (req, res, next) => {
  try {
    const { date, defaultStatus = 'present', records } = req.body;
    // records: [{ userId, status, checkInTime, checkOutTime, notes }]

    const attendanceDate = dayjs(date || new Date()).startOf('day').toDate();

    if (records && records.length > 0) {
      const approvedLeave = await getLeaveAttendanceForDate(
        req.hotelId,
        records.map((record) => record.userId),
        attendanceDate
      );
      const ops = [];
      for (const r of records) {
        const leaveType = approvedLeave.get(String(r.userId));
        if (leaveType) continue;
        const requestedStatus = r.status || defaultStatus;
        if (!['absent', 'on_leave'].includes(requestedStatus)) {
          const eligibility = await assertStaffEligibleForAttendance(
            req.hotelId,
            r.userId,
            attendanceDate
          );
          if (!eligibility.ok) continue;
        }
        const resolvedCheckIn = ['absent', 'on_leave'].includes(requestedStatus)
          ? ''
          : (r.checkInTime || '');
        const resolvedCheckOut = ['absent', 'on_leave'].includes(requestedStatus)
          ? ''
          : (r.checkOutTime || '');
        const evaluated = await evaluateAttendanceStatus({
          hotelId: req.hotelId,
          userId: r.userId,
          date: attendanceDate,
          checkInTime: resolvedCheckIn,
          checkOutTime: resolvedCheckOut,
          forcedStatus: ['absent', 'on_leave', 'half_day', 'late'].includes(requestedStatus)
            ? requestedStatus
            : undefined
        });
        ops.push({
          updateOne: {
            filter: { hotelId: req.hotelId, userId: r.userId, date: attendanceDate },
            update: {
              $set: {
                hotelId: req.hotelId,
                userId: r.userId,
                date: attendanceDate,
                checkInTime: resolvedCheckIn,
                checkOutTime: resolvedCheckOut,
                workingHours: calcHours(resolvedCheckIn, resolvedCheckOut),
                scheduledStartTime: evaluated.scheduledStartTime,
                lateMinutes: evaluated.lateMinutes,
                status: evaluated.status,
                notes: r.notes || ''
              }
            },
            upsert: true
          }
        });
      }
      if (ops.length) await Attendance.bulkWrite(ops);
    } else {
      // Mark ALL active staff as defaultStatus for the given date
      const allStaff = await StaffProfile.find({ hotelId: req.hotelId, status: 'active' });
      const inviteReadyUserIds = new Set(
        (await User.find({
          _id: { $in: allStaff.map((staff) => staff.userId) },
          isActive: true,
          mustSetPassword: { $ne: true }
        }).select('_id')).map((user) => String(user._id))
      );
      const approvedLeave = await getLeaveAttendanceForDate(
        req.hotelId,
        allStaff.map((staff) => staff.userId),
        attendanceDate
      );
      const ops = [];
      for (const s of allStaff) {
        if (!inviteReadyUserIds.has(String(s.userId))) continue;
        const leaveType = approvedLeave.get(String(s.userId));
        if (leaveType) continue;
        const shift = await resolveStaffShift(req.hotelId, s.userId, attendanceDate);
        if (!shift && !['absent', 'on_leave'].includes(defaultStatus)) continue;
        const resolvedCheckIn = ['absent', 'on_leave'].includes(defaultStatus)
          ? ''
          : (shift?.startTime || '');
        const resolvedCheckOut = ['absent', 'on_leave'].includes(defaultStatus)
          ? ''
          : (shift?.endTime || '');
        const evaluated = await evaluateAttendanceStatus({
          hotelId: req.hotelId,
          userId: s.userId,
          date: attendanceDate,
          checkInTime: resolvedCheckIn,
          checkOutTime: resolvedCheckOut,
          forcedStatus: ['absent', 'on_leave', 'half_day', 'late'].includes(defaultStatus)
            ? defaultStatus
            : undefined
        });
        ops.push({
          updateOne: {
            filter: { hotelId: req.hotelId, userId: s.userId, date: attendanceDate },
            update: {
              $set: {
                hotelId: req.hotelId,
                userId: s.userId,
                date: attendanceDate,
                checkInTime: resolvedCheckIn,
                checkOutTime: resolvedCheckOut,
                workingHours: calcHours(resolvedCheckIn, resolvedCheckOut),
                scheduledStartTime: evaluated.scheduledStartTime,
                lateMinutes: evaluated.lateMinutes,
                status: evaluated.status,
                notes: ''
              }
            },
            upsert: true
          }
        });
      }
      if (ops.length > 0) await Attendance.bulkWrite(ops);
    }

    await logAudit({
      hotelId: req.hotelId,
      action: 'BULK_MARK_ATTENDANCE',
      entity: 'Attendance',
      details: { date: attendanceDate, count: records?.length || 0, defaultStatus },
      req
    });
    res.json({ success: true, message: `Attendance marked for ${dayjs(attendanceDate).format('MMMM D, YYYY')}.` });
  } catch (err) {
    next(err);
  }
};

/**
 * Monthly attendance summary for all staff
 */
export const getAttendanceSummary = async (req, res, next) => {
  try {
    const { month } = req.query; // e.g. "2026-10"
    const targetMonth = month || dayjs().format('YYYY-MM');
    const start = dayjs(targetMonth).startOf('month').toDate();
    const end   = dayjs(targetMonth).endOf('month').toDate();
    const workingDays = dayjs(targetMonth).daysInMonth();

    const [allStaff, taxConfig, staffSalaries] = await Promise.all([
      StaffProfile.find({ hotelId: req.hotelId }).populate('userId', 'name email role'),
      StaffTaxConfig.findOne({ hotelId: req.hotelId }).lean(),
      StaffSalary.find({ hotelId: req.hotelId }).lean()
    ]);
    const salaryByStaffId = new Map();
    for (const row of staffSalaries) {
      salaryByStaffId.set(String(row.staffId), row);
      if (row.userId) salaryByStaffId.set(String(row.userId), row);
    }
    const pfPercent = Number(taxConfig?.pfPercent) || 0;
    const esiPercent = Number(taxConfig?.esiPercent) || 0;
    const pfActive = taxConfig?.pfActive !== false;
    const esiActive = taxConfig?.esiActive !== false;
    const ptMode = taxConfig?.professionTax?.mode || 'FIXED';

    const summary = await Promise.all(
      allStaff.map(async (s) => {
        const records = await Attendance.find({
          hotelId: req.hotelId,
          userId:  s.userId._id,
          date:    { $gte: start, $lte: end }
        });

        const present  = records.filter((r) => r.status === 'present').length;
        const { absent, onLeave } = await getLeaveAdjustedAttendanceCounts(
          req.hotelId,
          s.userId._id,
          records,
          start,
          end
        );
        const halfDay  = records.filter((r) => r.status === 'half_day').length;
        const late     = records.filter((r) => r.status === 'late').length;
        const totalHours = records.reduce((sum, r) => sum + (r.workingHours || 0), 0);

        const pay = salaryByStaffId.get(String(s._id))
          || salaryByStaffId.get(String(s.userId?._id || s.userId));
        const wages = pay?.wages || 'M';
        // Prefer payroll StaffSalary amounts; fall back to profile
        const gross = Number(pay?.salary != null ? pay.salary : (s.salary || 0));
        const basic = Number(pay?.basic != null ? pay.basic : (s.basicSalary || s.salary || 0));
        const allowancesAmt = Number(pay?.allowances != null ? pay.allowances : (s.allowances || 0));
        const profileFixedDeduction = Number(s.fixedDeductions || 0);
        const customDeductions = Array.isArray(pay?.deductions) ? pay.deductions : [];
        const customDeductionTotal = round2(
          customDeductions.reduce((sum, item) => sum + (Number(item.amount) || 0), 0)
        );
        const fixedDeductionAmt = round2(profileFixedDeduction + customDeductionTotal);

        const effectiveDays = present + late + onLeave + halfDay * 0.5;
        const oneDayGross = wages === 'D'
          ? round2(gross)
          : (workingDays > 0 ? round2(gross / workingDays) : 0);
        const oneDayBasic = wages === 'D'
          ? round2(basic)
          : (workingDays > 0 ? round2(basic / workingDays) : 0);

        // Gross already includes allowances — do not add allowances again.
        // Earned = (gross / days) × effectiveDays − PF − ESI − PT − fixed
        const attendanceEarnGross = wages === 'D'
          ? round2(gross * effectiveDays)
          : (workingDays > 0 ? round2((gross / workingDays) * effectiveDays) : 0);
        const attendanceEarnBasic = wages === 'D'
          ? round2(basic * effectiveDays)
          : (workingDays > 0 ? round2((basic / workingDays) * effectiveDays) : 0);

        // Unpaid gross for non-payable days (Gross − Total Deduction = Earned)
        const attendanceDeduction = round2(Math.max(0, gross - attendanceEarnGross));
        const allowanceDeduction = 0;

        const pfEligible = pay?.pfEligible === 'Y' && pfActive;
        const esiEligible = pay?.esiEligible === 'Y' && esiActive;
        // PF/ESI on prorated basic (0 if no payable days)
        const pfAmount = (pfEligible && attendanceEarnBasic > 0)
          ? round2(attendanceEarnBasic * pfPercent / 100)
          : 0;
        const esiAmount = (esiEligible && attendanceEarnBasic > 0)
          ? round2(attendanceEarnBasic * esiPercent / 100)
          : 0;
        // Profession tax (FIXED/SLAB) only when staff has payable days this month
        const professionTaxAmount = effectiveDays > 0
          ? round2(computeProfessionTax(taxConfig, gross))
          : 0;

        const statutoryDeduction = round2(pfAmount + esiAmount + professionTaxAmount);
        const totalDeduction = round2(
          attendanceDeduction + fixedDeductionAmt + statutoryDeduction
        );
        const earnedSalary = round2(
          attendanceEarnGross - statutoryDeduction - fixedDeductionAmt
        );

        // Check if salary already processed for this month
        const salaryRecord = await SalaryRecord.findOne({
          hotelId: req.hotelId,
          userId:  s.userId._id,
          month:   targetMonth
        });

        return {
          staffProfileId: s._id,
          userId:         s.userId._id,
          employeeId:     s.employeeId,
          name:           s.userId.name,
          email:          s.userId.email,
          role:           s.userId.role,
          department:     s.department,
          designation:    s.designation,
          wages,
          grossSalary:    gross,
          baseSalary:     basic,
          basicSalary:    basic,
          allowances:     allowancesAmt,
          oneDaySalary:   oneDayGross,
          oneDayBasic,
          workingDays,
          presentDays:    present,
          absentDays:     absent,
          halfDays:       halfDay,
          lateDays:       late,
          leaveDays:      onLeave,
          totalHours:     Math.round(totalHours * 10) / 10,
          effectiveDays:  Math.round(effectiveDays * 10) / 10,
          attendanceDeduction,
          allowanceDeduction,
          fixedDeductionAmount: fixedDeductionAmt,
          customDeductions,
          pfEligible: pfEligible ? 'Y' : 'N',
          pfPercent: pfEligible ? pfPercent : 0,
          pfAmount,
          esiEligible: esiEligible ? 'Y' : 'N',
          esiPercent: esiEligible ? esiPercent : 0,
          esiAmount,
          professionTaxMode: ptMode,
          professionTaxAmount,
          statutoryDeduction,
          packageAmount: round2(gross),
          earnedBeforeStatutory: attendanceEarnGross,
          earnedSalary,
          deductionAmount: totalDeduction,
          salaryStatus:   salaryRecord?.status || 'not_processed',
          salaryRecordId: salaryRecord?._id || null
        };
      })
    );

    res.json({
      success: true,
      data: {
        month: targetMonth,
        workingDays,
        taxConfig: taxConfig
          ? {
            basicPercent: taxConfig.basicPercent || 0,
            pfPercent,
            pfActive,
            esiPercent,
            esiActive,
            professionTax: taxConfig.professionTax || null
          }
          : null,
        summary,
        totalPayroll: summary.reduce((acc, s) => acc + s.earnedSalary, 0)
      }
    });
  } catch (err) {
    next(err);
  }
};

// ─── Salary Processing ────────────────────────────────────────────────────────
export const getSalaryHistory = async (req, res, next) => {
  try {
    const { month, staffProfileId, page = 1, limit = 30 } = req.query;
    const filter = { hotelId: req.hotelId };
    if (month)          filter.month          = month;
    if (staffProfileId) filter.staffProfileId = staffProfileId;

    const skip  = (parseInt(page) - 1) * parseInt(limit);
    const total = await SalaryRecord.countDocuments(filter);
    const records = await SalaryRecord.find(filter)
      .populate('userId',         'name email role')
      .populate('staffProfileId', 'employeeId department designation')
      .populate('processedBy',    'name')
      .sort({ month: -1, createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    res.json({
      success: true,
      data: { records, pagination: { total, page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) } }
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Process salary for one or all staff for a given month.
 * Creates SalaryRecord + auto-logs Expense with category 'salaries'.
 */
export const processSalary = async (req, res, next) => {
  try {
    const {
      month,              // "2026-10"
      staffProfileIds,    // array — if empty, process ALL staff
      paymentMethod = 'bank_transfer',
      bonuses = {},       // { staffProfileId: bonusAmount }
      notes = ''
    } = req.body;

    if (!month) {
      return res.status(400).json({ success: false, message: 'Month is required (format: YYYY-MM).' });
    }

    const targetMonth = month;
    const start       = dayjs(targetMonth).startOf('month').toDate();
    const end         = dayjs(targetMonth).endOf('month').toDate();
    const workingDays = dayjs(targetMonth).daysInMonth();

    // Determine which staff to process
    const filter = { hotelId: req.hotelId, status: 'active' };
    if (staffProfileIds?.length > 0) filter._id = { $in: staffProfileIds };

    const staffList = await StaffProfile.find(filter)
      .populate('userId', 'name email');

    const processed = [];
    const skipped   = [];

    for (const profile of staffList) {
      // Skip if already processed for this month
      const existing = await SalaryRecord.findOne({
        hotelId: req.hotelId,
        userId:  profile.userId._id,
        month:   targetMonth
      });
      if (existing && existing.status !== 'pending') {
        skipped.push({ name: profile.userId.name, reason: 'Already processed' });
        continue;
      }

      // Compute attendance-based earned salary
      const records = await Attendance.find({
        hotelId: req.hotelId,
        userId:  profile.userId._id,
        date:    { $gte: start, $lte: end }
      });

      const present  = records.filter((r) => r.status === 'present').length;
      const { absent, onLeave } = await getLeaveAdjustedAttendanceCounts(
        req.hotelId,
        profile.userId._id,
        records,
        start,
        end
      );
      const halfDay  = records.filter((r) => r.status === 'half_day').length;
      const late     = records.filter((r) => r.status === 'late').length;
      const totalHours = records.reduce((sum, r) => sum + (r.workingHours || 0), 0);

      const basic = Number(profile.basicSalary || profile.salary || 0);
      const allowancesAmt = Number(profile.allowances || 0);
      const fixedDeductionAmt = Number(profile.fixedDeductions || 0);
      const effectiveDays = present + late + onLeave + halfDay * 0.5;
      const earnedSalary  = records.length > 0
        ? Math.round((basic / workingDays) * effectiveDays * 100) / 100
        : basic;

      const attendanceDeduction = Math.round((basic - earnedSalary) * 100) / 100;
      const bonusAmount     = Number(bonuses[profile._id.toString()] || 0);
      const advances = await SalaryAdvance.find({
        hotelId: req.hotelId,
        userId: profile.userId._id,
        month: targetMonth,
        status: { $in: ['approved', 'pending'] }
      });
      const advanceAmount = advances.reduce((sum, a) => sum + a.amount, 0);
      const deductionAmount = Math.round((attendanceDeduction + fixedDeductionAmt + advanceAmount) * 100) / 100;
      const netSalary       = Math.round((earnedSalary + allowancesAmt + bonusAmount - fixedDeductionAmt - advanceAmount) * 100) / 100;

      // Auto-create Expense entry for salary payment
      const expense = await Expense.create({
        hotelId:       req.hotelId,
        propertyId:    req.propertyId || null,
        expenseNumber: generateReference('SAL'),
        category:      'salaries',
        amount:        netSalary,
        date:          dayjs(targetMonth).endOf('month').toDate(),
        description:   `Salary — ${profile.userId.name} (${profile.employeeId}) · ${dayjs(targetMonth).format('MMMM YYYY')}`,
        paymentMethod,
        status:        'approved',
        createdBy:     req.user._id,
        approvedBy:    req.user._id
      });

      // Create or update SalaryRecord
      const salaryRecord = await SalaryRecord.findOneAndUpdate(
        { hotelId: req.hotelId, userId: profile.userId._id, month: targetMonth },
        {
          hotelId:        req.hotelId,
          staffProfileId: profile._id,
          userId:         profile.userId._id,
          month:          targetMonth,
          baseSalary:     basic,
          workingDays,
          presentDays:    present,
          absentDays:     absent,
          halfDays:       halfDay,
          leaveDays:      onLeave,
          earnedSalary,
          deductionAmount,
          bonusAmount,
          allowances:     allowancesAmt,
          fixedDeductions: fixedDeductionAmt,
          advanceAmount,
          netSalary,
          paymentMethod,
          status:         'paid',
          expenseId:      expense._id,
          notes,
          processedBy:    req.user._id,
          processedAt:    new Date()
        },
        { upsert: true, new: true }
      );

      if (advances.length) {
        await SalaryAdvance.updateMany(
          { _id: { $in: advances.map((a) => a._id) } },
          { status: 'deducted' }
        );
      }

      processed.push({
        name:        profile.userId.name,
        employeeId:  profile.employeeId,
        netSalary,
        expenseRef:  expense.expenseNumber,
        salaryRecord
      });
    }

    await logAudit({
      hotelId: req.hotelId,
      action:  'SALARY_PROCESSED',
      entity:  'SalaryRecord',
      entityId: req.hotelId,
      details:  { month: targetMonth, processedCount: processed.length, skippedCount: skipped.length },
      req
    });
    if (processed.length > 0) {
      await notifyHotelOperations({
        hotelId: req.hotelId,
        title: 'Payroll processed',
        message: `Payroll was processed for ${processed.length} employee(s).`,
        module: 'payroll',
        eventType: 'payroll_processed',
        relatedRecordId: req.hotelId,
        link: '/staff',
        eventId: `payroll-processed:${targetMonth}:${req.hotelId}`
      });
    }

    res.json({
      success: true,
      message: `Salary processed for ${processed.length} staff member(s). ${skipped.length} skipped.`,
      data: { processed, skipped, totalPaid: processed.reduce((s, p) => s + p.netSalary, 0) }
    });
  } catch (err) {
    next(err);
  }
};

export const checkIn = async (req, res, next) => {
  try {
    if (
      req.user.role === ROLES.GUEST
      || !req.user.hotelId
      || String(req.user.hotelId) !== String(req.hotelId)
    ) {
      return res.status(403).json({ success: false, message: 'Only employees can mark attendance for their assigned hotel.' });
    }

    const punch = await resolvePunchClock(req.hotelId, new Date(), req.hotel);
    const { timestamp, time, attendanceDate } = punch;

    const eligibility = await assertStaffEligibleForAttendance(req.hotelId, req.user._id, attendanceDate);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({ success: false, message: eligibility.message });
    }

    const existing = await Attendance.findOne({ hotelId: req.hotelId, userId: req.user._id, date: attendanceDate });
    if (existing?.checkInTime) {
      return res.status(409).json({ success: false, message: 'Already checked in today.' });
    }

    const checkOutTime = existing?.checkOutTime || '';
    const evaluated = await evaluateAttendanceStatus({
      hotelId: req.hotelId,
      userId: req.user._id,
      date: attendanceDate,
      checkInTime: time,
      checkOutTime,
      forcedStatus: undefined
    });
    const workingHours = (time && checkOutTime) ? calcHours(time, checkOutTime) : 0;

    const record = existing
      ? await Attendance.findOneAndUpdate(
        { _id: existing._id },
        {
          $set: {
            checkInAt: timestamp,
            checkInTime: time,
            workingHours,
            scheduledStartTime: evaluated.scheduledStartTime,
            lateMinutes: evaluated.lateMinutes,
            status: evaluated.status
          }
        },
        { new: true, runValidators: true }
      )
      : await Attendance.create({
        hotelId: req.hotelId,
        userId: req.user._id,
        date: attendanceDate,
        checkInAt: timestamp,
        checkInTime: time,
        workingHours,
        scheduledStartTime: evaluated.scheduledStartTime,
        lateMinutes: evaluated.lateMinutes,
        status: evaluated.status
      });

    const lateLabel = formatLateDuration(record.lateMinutes);
    res.json({
      success: true,
      message: lateLabel
        ? `Checked in at ${record.checkInTime}. Late by ${lateLabel}.`
        : `Checked in at ${record.checkInTime}.`,
      data: record
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Already checked in today.' });
    }
    next(err);
  }
};

export const checkOut = async (req, res, next) => {
  try {
    if (
      req.user.role === ROLES.GUEST
      || !req.user.hotelId
      || String(req.user.hotelId) !== String(req.hotelId)
    ) {
      return res.status(403).json({ success: false, message: 'Only employees can mark attendance for their assigned hotel.' });
    }

    const punch = await resolvePunchClock(req.hotelId, new Date(), req.hotel);
    const { timestamp, time, attendanceDate } = punch;

    const eligibility = await assertStaffEligibleForAttendance(req.hotelId, req.user._id, attendanceDate);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({ success: false, message: eligibility.message });
    }

    const record = await Attendance.findOne({ hotelId: req.hotelId, userId: req.user._id, date: attendanceDate });
    if (!record?.checkInTime) {
      return res.status(400).json({ success: false, message: 'Check in before checking out.' });
    }
    if (record.checkOutTime) {
      return res.status(409).json({ success: false, message: 'Already checked out today.' });
    }

    // Prefer punch-clock HH:mm duration so Hours matches what admin sees
    const workingHours = calcHours(record.checkInTime, time);
    const evaluated = await evaluateAttendanceStatus({
      hotelId: req.hotelId,
      userId: req.user._id,
      date: attendanceDate,
      checkInTime: record.checkInTime,
      checkOutTime: time,
      forcedStatus: undefined
    });
    const updates = {
      checkOutAt: timestamp,
      checkOutTime: time,
      workingHours,
      status: evaluated.status,
      lateMinutes: evaluated.lateMinutes,
      scheduledStartTime: evaluated.scheduledStartTime
    };
    const updatedRecord = await Attendance.findOneAndUpdate(
      { _id: record._id, checkOutAt: null },
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!updatedRecord) {
      return res.status(409).json({ success: false, message: 'Already checked out today.' });
    }
    const workedLabel = formatLateDuration(Math.round((updatedRecord.workingHours || 0) * 60)) || '0m';
    const earlyNote = updatedRecord.status === 'half_day' ? ' Marked half day (checked out before shift end).' : '';
    const lateNote = updatedRecord.lateMinutes >= 1
      ? ` Late +${formatLateDuration(updatedRecord.lateMinutes)}.`
      : '';
    res.json({
      success: true,
      message: `Checked out at ${time}. Worked ${workedLabel}.${earlyNote}${lateNote}`,
      data: updatedRecord
    });
  } catch (err) {
    if (err.name === 'VersionError') {
      return res.status(409).json({
        success: false,
        message: 'Attendance changed while this request was being processed. Retry the request.'
      });
    }
    next(err);
  }
};

export const getMyAttendance = async (req, res, next) => {
  try {
    const { month } = req.query;
    const targetMonth = month || dayjs().format('YYYY-MM');
    const start = dayjs(targetMonth).startOf('month').toDate();
    const end = dayjs(targetMonth).endOf('month').toDate();
    const storedRecords = await Attendance.find({
      hotelId: req.hotelId,
      userId: req.user._id,
      date: { $gte: start, $lte: end }
    }).sort({ date: -1 });
    const storedToday = await Attendance.findOne({
      hotelId: req.hotelId,
      userId: req.user._id,
      date: dayjs().startOf('day').toDate()
    });
    const leaveDays = new Map();
    const leaveRequests = await LeaveRequest.find({
      hotelId: req.hotelId,
      userId: req.user._id,
      status: 'approved',
      startDate: { $lte: end },
      endDate: { $gte: start }
    }).select('startDate endDate leaveType').lean();
    for (const leave of leaveRequests) {
      let current = dayjs(leave.startDate).isBefore(start, 'day') ? dayjs(start) : dayjs(leave.startDate);
      const leaveEnd = dayjs(leave.endDate).isAfter(end, 'day') ? dayjs(end) : dayjs(leave.endDate);
      while (!current.isAfter(leaveEnd, 'day')) {
        leaveDays.set(current.format('YYYY-MM-DD'), leave.leaveType);
        current = current.add(1, 'day');
      }
    }
    const recordsByDate = new Map(storedRecords.map((record) => [dayjs(record.date).format('YYYY-MM-DD'), record]));
    for (const [date, leaveType] of leaveDays) {
      const existing = recordsByDate.get(date);
      if (existing) {
        if (!['absent', 'on_leave'].includes(existing.status)) continue;
        const data = existing.toObject();
        data.status = 'on_leave';
        data.notes = `Approved leave: ${leaveType}`;
        recordsByDate.set(date, data);
      } else {
        recordsByDate.set(date, {
          _id: `leave-${date}`,
          userId: req.user._id,
          date: dayjs(date).toDate(),
          checkInTime: '',
          checkOutTime: '',
          workingHours: 0,
          status: 'on_leave',
          notes: `Approved leave: ${leaveType}`
        });
      }
    }
    const records = [...recordsByDate.values()].sort((a, b) => dayjs(b.date).valueOf() - dayjs(a.date).valueOf());
    const today = records.find((record) => dayjs(record.date).isSame(dayjs(), 'day')) || storedToday;
    res.json({
      success: true,
      data: {
        month: targetMonth,
        today,
        records,
        totals: {
          present: records.filter((r) => r.status === 'present').length,
          late: records.filter((r) => r.status === 'late').length,
          leave: records.filter((r) => r.status === 'on_leave').length,
          hours: records.reduce((sum, r) => sum + (r.workingHours || 0), 0)
        }
      }
    });
  } catch (err) {
    next(err);
  }
};

export const getAdvances = async (req, res, next) => {
  try {
    const { month } = req.query;
    const filter = { hotelId: req.hotelId };
    if (month) filter.month = month;
    const advances = await SalaryAdvance.find(filter)
      .populate('userId', 'name email')
      .populate('staffProfileId', 'employeeId designation')
      .sort({ createdAt: -1 });
    res.json({ success: true, data: advances });
  } catch (err) {
    next(err);
  }
};

export const createAdvance = async (req, res, next) => {
  try {
    const { staffProfileId, amount, month, notes = '' } = req.body;
    const profile = await StaffProfile.findOne({ _id: staffProfileId, hotelId: req.hotelId });
    if (!profile) return res.status(404).json({ success: false, message: 'Staff profile not found.' });
    const advance = await SalaryAdvance.create({
      hotelId: req.hotelId,
      staffProfileId: profile._id,
      userId: profile.userId,
      amount: Number(amount),
      month: month || dayjs().format('YYYY-MM'),
      notes,
      status: 'approved',
      createdBy: req.user._id
    });
    res.status(201).json({ success: true, data: advance });
  } catch (err) {
    next(err);
  }
};

export const exportSalaryCsv = async (req, res, next) => {
  try {
    const { month } = req.query;
    const filter = { hotelId: req.hotelId };
    if (month) filter.month = month;
    const records = await SalaryRecord.find(filter)
      .populate('userId', 'name email')
      .populate('staffProfileId', 'employeeId department designation');

    const header = ['Employee', 'Email', 'Employee ID', 'Month', 'Basic', 'Allowances', 'Attendance Deduction', 'Advances', 'Bonus', 'Net Salary', 'Status', 'Payment Method'];
    const rows = records.map((r) => [
      r.userId?.name,
      r.userId?.email,
      r.staffProfileId?.employeeId,
      r.month,
      r.baseSalary,
      r.allowances,
      r.deductionAmount,
      r.advanceAmount,
      r.bonusAmount,
      r.netSalary,
      r.status,
      r.paymentMethod
    ].join(','));
    const csv = [header.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="payroll-${month || 'all'}.csv"`);
    res.send(csv);
  } catch (err) {
    next(err);
  }
};
