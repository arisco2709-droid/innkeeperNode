import dayjs from 'dayjs';
import {
  Room, Reservation, Invoice, Payment, HousekeepingTask, MaintenanceTicket, FoodOrder
} from '../models/index.js';
import { ROOM_STATUS, HOUSEKEEPING_STATUS, RESERVATION_STATUS, PAYMENT_STATUS } from '../config/constants.js';

export const getDashboardSummary = async (req, res, next) => {
  try {
    const hotelId = req.hotelId;
    const todayStart = dayjs().startOf('day').toDate();
    const todayEnd = dayjs().endOf('day').toDate();
    const monthStart = dayjs().startOf('month').toDate();
    const monthEnd = dayjs().endOf('month').toDate();
    const trendStart = dayjs().subtract(6, 'day').startOf('day').toDate();
    const serverTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const activeReservationStatuses = [
      RESERVATION_STATUS.APPROVED,
      RESERVATION_STATUS.CONFIRMED,
      RESERVATION_STATUS.CHECKED_IN
    ];

    const [
      roomStatsRows,
      reservationStatsRows,
      revenueRows,
      pendingBalanceAgg,
      recentBookings,
      recentTransactions,
      housekeepingAlerts,
      maintenanceAlerts,
      revenueTrendRows,
      bookingTrendRows
    ] = await Promise.all([
      Room.aggregate([
        { $match: { hotelId } },
        {
          $group: {
            _id: null,
            totalRooms: {
              $sum: { $cond: [{ $eq: ['$isActive', true] }, 1, 0] }
            },
            availableRooms: {
              $sum: {
                $cond: [{
                  $and: [
                    { $eq: ['$isActive', true] },
                    { $eq: ['$roomStatus', ROOM_STATUS.AVAILABLE] },
                    { $eq: ['$housekeepingStatus', HOUSEKEEPING_STATUS.CLEAN] },
                    { $ne: ['$maintenanceStatus', 'out_of_order'] }
                  ]
                }, 1, 0]
              }
            },
            occupiedRooms: {
              $sum: { $cond: [{ $eq: ['$roomStatus', ROOM_STATUS.OCCUPIED] }, 1, 0] }
            },
            reservedRooms: {
              $sum: { $cond: [{ $eq: ['$roomStatus', ROOM_STATUS.RESERVED] }, 1, 0] }
            },
            dirtyRooms: {
              $sum: {
                $cond: [{
                  $in: [
                    '$housekeepingStatus',
                    [HOUSEKEEPING_STATUS.DIRTY, HOUSEKEEPING_STATUS.CLEANING_IN_PROGRESS]
                  ]
                }, 1, 0]
              }
            }
          }
        }
      ]),
      Reservation.aggregate([
        { $match: { hotelId } },
        {
          $group: {
            _id: null,
            todayArrivals: {
              $sum: {
                $cond: [{
                  $and: [
                    { $in: ['$status', activeReservationStatuses] },
                    { $gte: ['$checkInDate', todayStart] },
                    { $lte: ['$checkInDate', todayEnd] }
                  ]
                }, 1, 0]
              }
            },
            todayDepartures: {
              $sum: {
                $cond: [{
                  $and: [
                    { $in: ['$status', [RESERVATION_STATUS.CHECKED_IN, RESERVATION_STATUS.CHECKED_OUT]] },
                    { $gte: ['$checkOutDate', todayStart] },
                    { $lte: ['$checkOutDate', todayEnd] }
                  ]
                }, 1, 0]
              }
            },
            activeReservations: {
              $sum: {
                $cond: [{ $in: ['$status', activeReservationStatuses] }, 1, 0]
              }
            }
          }
        }
      ]),
      Payment.aggregate([
        {
          $match: {
            hotelId,
            status: 'captured',
            paymentDate: { $gte: monthStart, $lte: monthEnd }
          }
        },
        {
          $group: {
            _id: null,
            monthlyRevenue: { $sum: '$amount' },
            todayRevenue: {
              $sum: {
                $cond: [{
                  $and: [
                    { $gte: ['$paymentDate', todayStart] },
                    { $lte: ['$paymentDate', todayEnd] }
                  ]
                }, '$amount', 0]
              }
            }
          }
        }
      ]),
      Invoice.aggregate([
        {
          $match: {
            hotelId,
            status: { $in: ['issued', 'partially_paid'] }
          }
        },
        { $group: { _id: null, total: { $sum: '$balanceAmount' } } }
      ]),
      Reservation.find({ hotelId })
        .select('bookingReference guestName checkInDate status totalAmount createdAt')
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      Payment.find({ hotelId })
        .select('amount method paymentDate status invoiceId')
        .populate('invoiceId', 'invoiceNumber')
        .sort({ paymentDate: -1 })
        .limit(5)
        .lean(),
      HousekeepingTask.find({
        hotelId,
        status: { $in: [HOUSEKEEPING_STATUS.DIRTY, HOUSEKEEPING_STATUS.CLEANING_IN_PROGRESS] }
      })
        .select('status roomId')
        .populate('roomId', 'roomNumber floor')
        .limit(5)
        .lean(),
      MaintenanceTicket.find({
        hotelId,
        status: { $in: ['open', 'in_progress'] }
      })
        .select('ticketNumber issueDescription priority status')
        .sort({ priority: -1 })
        .limit(5)
        .lean(),
      Payment.aggregate([
        {
          $match: {
            hotelId,
            status: 'captured',
            paymentDate: { $gte: trendStart, $lte: todayEnd }
          }
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: '%Y-%m-%d',
                date: '$paymentDate',
                timezone: serverTimezone
              }
            },
            total: { $sum: '$amount' }
          }
        }
      ]),
      Reservation.aggregate([
        {
          $match: {
            hotelId,
            createdAt: { $gte: trendStart, $lte: todayEnd }
          }
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: '%Y-%m-%d',
                date: '$createdAt',
                timezone: serverTimezone
              }
            },
            count: { $sum: 1 }
          }
        }
      ])
    ]);

    const roomStats = roomStatsRows[0] || {};
    const reservationStats = reservationStatsRows[0] || {};
    const revenueStats = revenueRows[0] || {};
    const totalRooms = roomStats.totalRooms || 0;
    const occupiedRooms = roomStats.occupiedRooms || 0;
    const occupancyRate = totalRooms > 0 ? Math.round((occupiedRooms / totalRooms) * 100) : 0;

    const revenueByDay = new Map(revenueTrendRows.map((row) => [row._id, row.total || 0]));
    const bookingsByDay = new Map(bookingTrendRows.map((row) => [row._id, row.count || 0]));
    const revenueTrend = [];
    for (let i = 6; i >= 0; i -= 1) {
      const day = dayjs().subtract(i, 'day');
      const key = day.format('YYYY-MM-DD');
      revenueTrend.push({
        date: day.format('MMM DD'),
        revenue: revenueByDay.get(key) || 0,
        bookings: bookingsByDay.get(key) || 0
      });
    }

    res.json({
      success: true,
      data: {
        totalRooms,
        availableRooms: roomStats.availableRooms || 0,
        occupiedRooms,
        reservedRooms: roomStats.reservedRooms || 0,
        dirtyRooms: roomStats.dirtyRooms || 0,
        occupancyRate,
        todayArrivals: reservationStats.todayArrivals || 0,
        todayDepartures: reservationStats.todayDepartures || 0,
        todayRevenue: revenueStats.todayRevenue || 0,
        monthlyRevenue: revenueStats.monthlyRevenue || 0,
        pendingPayments: pendingBalanceAgg[0]?.total || 0,
        activeReservations: reservationStats.activeReservations || 0,
        recentBookings,
        recentTransactions,
        housekeepingAlerts,
        maintenanceAlerts,
        revenueTrend
      }
    });
  } catch (err) {
    next(err);
  }
};

export const getFinancialReport = async (req, res, next) => {
  try {
    const { startDate, endDate } = req.query;
    const start = startDate ? dayjs(startDate).startOf('day').toDate() : dayjs().startOf('month').toDate();
    const end = endDate ? dayjs(endDate).endOf('day').toDate() : dayjs().endOf('month').toDate();

    // Invoices issued in range
    const invoices = await Invoice.find({
      hotelId: req.hotelId,
      createdAt: { $gte: start, $lte: end }
    }).populate('guestId', 'name email');

    const totalInvoiced = invoices.reduce((acc, i) => acc + i.totalAmount, 0);
    const totalCollected = invoices.reduce((acc, i) => acc + i.paidAmount, 0);
    const totalOutstanding = invoices.reduce((acc, i) => acc + i.balanceAmount, 0);

    // Payments in range
    const payments = await Payment.find({
      hotelId: req.hotelId,
      status: 'captured',
      paymentDate: { $gte: start, $lte: end }
    });

    const paymentByMethod = payments.reduce((acc, p) => {
      acc[p.method] = (acc[p.method] || 0) + p.amount;
      return acc;
    }, {});

    const restaurantSalesByDiningType = await FoodOrder.aggregate([
      {
        $match: {
          hotelId: req.hotelId,
          status: { $ne: 'cancelled' },
          createdAt: { $gte: start, $lte: end }
        }
      },
      { $unwind: '$items' },
      {
        $group: {
          _id: {
            $cond: [
              { $eq: [{ $ifNull: ['$items.diningType', { $ifNull: ['$diningType', 'non_ac'] }] }, 'ac'] },
              'ac',
              'non_ac'
            ]
          },
          salesAmount: { $sum: '$items.amount' },
          itemCount: { $sum: '$items.quantity' },
          orderIds: { $addToSet: '$_id' }
        }
      },
      {
        $project: {
          _id: 0,
          diningType: '$_id',
          salesAmount: 1,
          itemCount: 1,
          orderCount: { $size: '$orderIds' }
        }
      }
    ]);
    const restaurantSales = {
      ac: restaurantSalesByDiningType.find((entry) => entry.diningType === 'ac') || {
        salesAmount: 0, itemCount: 0, orderCount: 0
      },
      nonAc: restaurantSalesByDiningType.find((entry) => entry.diningType === 'non_ac') || {
        salesAmount: 0, itemCount: 0, orderCount: 0
      }
    };

    res.json({
      success: true,
      data: {
        totalInvoiced,
        totalCollected,
        totalOutstanding,
        paymentByMethod,
        restaurantSales,
        invoicesCount: invoices.length,
        paymentsCount: payments.length
      }
    });
  } catch (err) {
    next(err);
  }
};

export const exportReportCSV = async (req, res, next) => {
  try {
    const { type = 'reservations' } = req.query;

    if (type === 'reservations') {
      const records = await Reservation.find({ hotelId: req.hotelId }).sort({ createdAt: -1 });
      const csvRows = [
        'Booking Reference,Guest Name,Check-In,Check-Out,Total Amount,Paid Amount,Balance,Status,Payment Status'
      ];

      records.forEach(r => {
        csvRows.push(
          `"${r.bookingReference}","${r.guestName}","${dayjs(r.checkInDate).format('YYYY-MM-DD')}","${dayjs(r.checkOutDate).format('YYYY-MM-DD')}",${r.totalAmount},${r.paidAmount},${r.balanceAmount},"${r.status}","${r.paymentStatus}"`
        );
      });

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=reservations-${dayjs().format('YYYY-MM-DD')}.csv`);
      return res.send(csvRows.join('\n'));
    }

    if (type === 'invoices') {
      const records = await Invoice.find({ hotelId: req.hotelId }).populate('guestId', 'name').sort({ createdAt: -1 });
      const csvRows = [
        'Invoice Number,Guest Name,Subtotal,Tax,Total Amount,Paid Amount,Balance,Status,Issued Date'
      ];

      records.forEach(inv => {
        csvRows.push(
          `"${inv.invoiceNumber}","${inv.guestId?.name || 'Guest'}",${inv.subtotal},${inv.taxAmount},${inv.totalAmount},${inv.paidAmount},${inv.balanceAmount},"${inv.status}","${dayjs(inv.createdAt).format('YYYY-MM-DD')}"`
        );
      });

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=invoices-${dayjs().format('YYYY-MM-DD')}.csv`);
      return res.send(csvRows.join('\n'));
    }

    res.status(400).json({ success: false, message: 'Invalid report export type.' });
  } catch (err) {
    next(err);
  }
};
