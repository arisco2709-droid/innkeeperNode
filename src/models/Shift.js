import mongoose from 'mongoose';

const shiftSchema = new mongoose.Schema({
  hotelId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Hotel',
    required: true,
    index: true
  },
  propertyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Property'
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  // Legacy one-off calendar date (kept for older records)
  shiftDate: {
    type: Date,
    index: true
  },
  // Specific weekday roster: 0=Sun … 6=Sat (dayjs().day())
  weekdays: {
    type: [{
      type: Number,
      min: 0,
      max: 6
    }],
    default: undefined
  },
  // true = same hours every day of the week
  isGeneral: {
    type: Boolean,
    default: false,
    index: true
  },
  shiftType: {
    type: String,
    enum: ['morning', 'evening', 'night', 'general'],
    default: 'general'
  },
  startTime: {
    type: String,
    required: true
  },
  endTime: {
    type: String,
    required: true
  },
  status: {
    type: String,
    enum: ['scheduled', 'completed', 'absent', 'cancelled'],
    default: 'scheduled'
  },
  notes: {
    type: String,
    default: ''
  }
}, {
  timestamps: true
});

shiftSchema.pre('validate', function validateShiftScope(next) {
  if (this.isGeneral) return next();
  const hasWeekdays = Array.isArray(this.weekdays) && this.weekdays.length > 0;
  if (!hasWeekdays && !this.shiftDate) {
    this.invalidate('weekdays', 'Select at least one weekday for a specific shift.');
  }
  next();
});

export const Shift = mongoose.models.Shift || mongoose.model('Shift', shiftSchema);
