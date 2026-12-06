import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { setup, teardown } from './setup.js';
import { seedDatabase } from '../utils/seeder.js';
import { User, Attendance, Hotel, Shift } from '../models/index.js';

const hotelLatitude = 25.7617;
const hotelLongitude = -80.1918;

let employeeToken = '';
let adminToken = '';
let guestToken = '';
let guestId = '';
let hotelId = '';

beforeAll(async () => {
  await setup();
  await seedDatabase();

  const employeeLogin = await request(app).post('/api/v1/auth/login').send({
    email: 'reception@grandregal.com', password: 'StaffPassword123!'
  });
  employeeToken = employeeLogin.body.data.accessToken;
  hotelId = employeeLogin.body.data.user.hotelId;

  const adminLogin = await request(app).post('/api/v1/auth/login').send({
    email: 'admin@grandregal.com', password: 'HotelPassword123!'
  });
  adminToken = adminLogin.body.data.accessToken;

  const guest = await User.create({
    name: 'Attendance Test Guest',
    email: 'attendance-guest@example.com',
    password: 'GuestPassword123!',
    role: 'guest',
    hotelId,
    isActive: true
  });
  guestId = guest._id;

  const guestLogin = await request(app).post('/api/v1/auth/login').send({
    email: 'attendance-guest@example.com', password: 'GuestPassword123!'
  });
  guestToken = guestLogin.body.data.accessToken;
});

beforeEach(async () => {
  await Attendance.deleteMany({});
  await Hotel.updateOne(
    { _id: hotelId },
    { $set: { attendanceLocation: { latitude: hotelLatitude, longitude: hotelLongitude } } }
  );

  const employee = await User.findOne({ email: 'reception@grandregal.com' }).select('_id');
  if (employee) {
    await Shift.deleteMany({ hotelId, userId: employee._id });
    await Shift.create({
      hotelId,
      userId: employee._id,
      startTime: '09:00',
      endTime: '18:00',
      isGeneral: true,
      weekdays: [],
      status: 'scheduled'
    });
  }
});

afterAll(async () => { await teardown(); });

describe('Employee attendance punches', () => {
  it('accepts check-in/out without location and prevents duplicate or invalid sequences', async () => {
    const checkIn = await request(app)
      .post('/api/v1/staff/attendance/check-in')
      .set('Authorization', ['Bearer', employeeToken].join(' '))
      .send({});
    expect(checkIn.status).toBe(200);
    expect(checkIn.body.data.checkInTime).toMatch(/^\d{2}:\d{2}$/);
    expect(checkIn.body.data.checkInAt).toBeTruthy();

    const duplicateCheckIn = await request(app)
      .post('/api/v1/staff/attendance/check-in')
      .set('Authorization', ['Bearer', employeeToken].join(' '))
      .send({});
    expect(duplicateCheckIn.status).toBe(409);

    const checkOut = await request(app)
      .post('/api/v1/staff/attendance/check-out')
      .set('Authorization', ['Bearer', employeeToken].join(' '))
      .send({});
    expect(checkOut.status).toBe(200);
    expect(checkOut.body.data.checkOutAt).toBeTruthy();

    const duplicateCheckOut = await request(app)
      .post('/api/v1/staff/attendance/check-out')
      .set('Authorization', ['Bearer', employeeToken].join(' '))
      .send({});
    expect(duplicateCheckOut.status).toBe(409);
  });

  it('requires a check-in before check-out', async () => {
    const checkOut = await request(app)
      .post('/api/v1/staff/attendance/check-out')
      .set('Authorization', ['Bearer', employeeToken].join(' '))
      .send({});
    expect(checkOut.status).toBe(400);
    expect(checkOut.body.message).toBe('Check in before checking out.');
  });

  it('allows check-in even when hotel attendance location is not configured', async () => {
    await Hotel.updateOne({ _id: hotelId }, { $set: { attendanceLocation: null } });

    const response = await request(app)
      .post('/api/v1/staff/attendance/check-in')
      .set('Authorization', ['Bearer', employeeToken].join(' '))
      .send({});

    expect(response.status).toBe(200);
    expect(await Attendance.countDocuments({})).toBe(1);
  });

  it('preserves optional hotel coordinates across partial settings updates', async () => {
    const settings = {
      name: 'Grand Regal Updated',
      phone: '+1 - 5555550101',
      address: '100 Updated Avenue',
      city: 'Miami Beach',
      state: 'Florida',
      country: 'United States',
      postalCode: '33139',
      taxNumber: 'US-TAX-UPDATE',
      currency: 'EUR',
      timezone: 'America/New_York',
      checkInTime: '14:30',
      checkOutTime: '10:30',
      cancellationPolicy: 'Refundable up to 48 hours before arrival',
      invoicePrefix: 'GRU'
    };

    for (const [field, value] of Object.entries(settings)) {
      const response = await request(app)
        .put('/api/v1/hotels')
        .set('Authorization', ['Bearer', adminToken].join(' '))
        .send({ [field]: value });
      expect(response.status).toBe(200);

      const saved = await Hotel.findById(hotelId).lean();
      expect(saved[field]).toBe(value);
      expect(saved.attendanceLocation.latitude).toBe(hotelLatitude);
      expect(saved.attendanceLocation.longitude).toBe(hotelLongitude);
    }

    const combined = await request(app)
      .put('/api/v1/hotels')
      .set('Authorization', ['Bearer', adminToken].join(' '))
      .send({ name: 'Grand Regal Combined', taxNumber: 'US-TAX-COMBINED' });
    expect(combined.status).toBe(200);

    const refreshed = await request(app)
      .get('/api/v1/hotels')
      .set('Authorization', ['Bearer', adminToken].join(' '));
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.hotel.attendanceLocation.latitude).toBe(hotelLatitude);
    expect(refreshed.body.data.hotel.attendanceLocation.longitude).toBe(hotelLongitude);
  });

  it('allows coordinate-free settings updates and rejects incomplete coordinate pairs', async () => {
    await Hotel.updateOne(
      { _id: hotelId },
      { $set: { attendanceLocation: null } }
    );

    const unrelatedUpdate = await request(app)
      .put('/api/v1/hotels')
      .set('Authorization', ['Bearer', adminToken].join(' '))
      .send({ currency: 'INR', invoicePrefix: 'INC' });
    expect(unrelatedUpdate.status).toBe(200);

    const incompleteLatitude = await request(app)
      .put('/api/v1/hotels')
      .set('Authorization', ['Bearer', adminToken].join(' '))
      .send({ attendanceLocation: { latitude: 25.765 } });
    expect(incompleteLatitude.status).toBe(400);
    expect(incompleteLatitude.body.message).toContain('latitude and longitude');

    const incompleteLongitude = await request(app)
      .put('/api/v1/hotels')
      .set('Authorization', ['Bearer', adminToken].join(' '))
      .send({ attendanceLocation: { longitude: -80.195 } });
    expect(incompleteLongitude.status).toBe(400);

    const saved = await Hotel.findById(hotelId).lean();
    expect(saved.currency).toBe('INR');
    expect(saved.invoicePrefix).toBe('INC');
    expect(saved.attendanceLocation).toBeNull();
  });

  it('prevents guests from creating attendance records', async () => {
    const checkIn = await request(app)
      .post('/api/v1/staff/attendance/check-in')
      .set('Authorization', ['Bearer', guestToken].join(' '))
      .send({});
    const checkOut = await request(app)
      .post('/api/v1/staff/attendance/check-out')
      .set('Authorization', ['Bearer', guestToken].join(' '))
      .send({});

    expect(checkIn.status).toBe(403);
    expect(checkOut.status).toBe(403);
    expect(await Attendance.countDocuments({ userId: guestId })).toBe(0);
  });

  it('prevents non-admin employees from manually creating attendance records', async () => {
    const response = await request(app)
      .post('/api/v1/staff/attendance')
      .set('Authorization', ['Bearer', employeeToken].join(' '))
      .send({ userId: guestId, date: new Date().toISOString() });

    expect(response.status).toBe(403);
  });
});
