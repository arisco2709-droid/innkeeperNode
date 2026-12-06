import { StaffSalary } from '../../models/StaffSalary.js';
import { StaffProfile } from '../../models/StaffProfile.js';
import { StaffTaxConfig } from '../../models/StaffTaxConfig.js';

const isProfilePayrollActive = (profile) => {
  const status = String(profile?.status || 'active').toLowerCase();
  return !['terminated', 'inactive', 'resigned'].includes(status);
};

const resolveCompensation = (profile, taxConfig) => {
  const salary = Number(profile?.salary || 0);
  const pct = Number(taxConfig?.basicPercent) || 0;
  let basic = Number(profile?.basicSalary || 0);
  if (pct > 0) {
    basic = Math.round((salary * pct) / 100);
  } else if (!basic && salary) {
    basic = salary;
  }
  return {
    salary,
    basic,
    allowances: Number(profile?.allowances || 0)
  };
};

export const syncStaffSalaryFromProfile = async (profile, { hotelId, overwritePay = true } = {}) => {
  if (!profile?._id) return null;
  const hid = hotelId || profile.hotelId;
  const taxConfig = await StaffTaxConfig.findOne({ hotelId: hid }).lean();
  const pay = resolveCompensation(profile, taxConfig);
  const isActive = isProfilePayrollActive(profile);

  const existing = await StaffSalary.findOne({ hotelId: hid, staffId: profile._id });
  if (existing) {
    existing.userId = profile.userId;
    existing.isActive = isActive;
    if (overwritePay) {
      existing.salary = pay.salary;
      existing.basic = pay.basic;
      existing.allowances = pay.allowances;
    }
    await existing.save();
    return existing;
  }

  return StaffSalary.create({
    hotelId: hid,
    staffId: profile._id,
    userId: profile.userId,
    wages: 'M',
    salary: pay.salary,
    basic: pay.basic,
    allowances: pay.allowances,
    earnings: [],
    deductions: [],
    bank: {},
    pfEligible: 'N',
    esiEligible: 'N',
    isActive
  });
};

export const ensureHotelStaffSalariesSynced = async (hotelId) => {
  const [profiles, existing] = await Promise.all([
    StaffProfile.find({ hotelId }),
    StaffSalary.find({ hotelId }).select('staffId')
  ]);
  const have = new Set(existing.map((row) => String(row.staffId)));
  const missing = profiles.filter((profile) => !have.has(String(profile._id)));

  for (const profile of missing) {
    await syncStaffSalaryFromProfile(profile, { hotelId, overwritePay: true });
  }

  const salaryByStaff = new Map(
    (await StaffSalary.find({ hotelId }).select('staffId isActive')).map((row) => [String(row.staffId), row])
  );
  const statusUpdates = [];
  for (const profile of profiles) {
    const row = salaryByStaff.get(String(profile._id));
    if (!row) continue;
    const nextActive = isProfilePayrollActive(profile);
    if (row.isActive !== nextActive) {
      row.isActive = nextActive;
      statusUpdates.push(row.save());
    }
  }
  if (statusUpdates.length) await Promise.all(statusUpdates);

  return { created: missing.length, statusUpdated: statusUpdates.length };
};