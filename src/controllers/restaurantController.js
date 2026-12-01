import {
  MenuCategory, MenuItem, FoodOrder, Reservation, Invoice, Room, RestaurantTable, Property, Hotel,
  InventoryRecipe, ProductionBatch, InventorySettings, PreparedFoodMovement
} from '../models/index.js';
import { FOOD_ORDER_STATUS, RESERVATION_STATUS } from '../config/constants.js';
import { generateReference } from '../utils/reference.js';
import { logAudit } from '../services/auditService.js';
import { formatCurrency } from '../utils/currency.js';
import mongoose from 'mongoose';
import { notifyRoles } from '../services/notificationService.js';
import {
  consumePreparedFoodForOrder, consumeRecipesForOrder, releasePreparedFoodReservationsForOrder,
  reservePreparedFoodForOrder, reverseRecipeConsumptionForOrder, runInventoryTransaction
} from '../services/inventoryService.js';

const resolveRestaurantProperty = async (req, res) => {
  const propertyId = req.propertyId || req.user.propertyId
    || (req.user.role === 'super_admin' && (req.query.propertyId || req.body?.propertyId));
  if (!propertyId) {
    res.status(403).json({ success: false, message: 'A restaurant property must be assigned to this account.' });
    return null;
  }

  if (!mongoose.isValidObjectId(propertyId)) {
    res.status(400).json({ success: false, message: 'A valid restaurant property is required.' });
    return null;
  }

  const property = await Property.findOne({ _id: propertyId, hotelId: req.hotelId, status: 'active' }).select('_id');
  if (!property) {
    res.status(404).json({ success: false, message: 'Restaurant property not found or inactive.' });
    return null;
  }

  return property._id;
};

const finiteMenuPrice = (value) => {
  const price = Number(value);
  return Number.isFinite(price) ? price : null;
};

const getMenuItemPrice = (menuItem, diningType) => {
  const nonAcPrice = menuItem.nonAcPricingEnabled === false
    ? null
    : finiteMenuPrice(menuItem.nonAcPrice ?? menuItem.price);
  if (diningType === 'ac') {
    if (menuItem.acPricingEnabled !== true) return null;
    return finiteMenuPrice(menuItem.acPrice) ?? nonAcPrice;
  }
  return nonAcPrice;
};

const validateMenuItemPricing = (pricing, currentItem = null) => {
  const { acPricingEnabled, acPrice, nonAcPricingEnabled, nonAcPrice, price } = pricing;
  for (const [field, value] of Object.entries({ acPrice, nonAcPrice, price })) {
    if (value === undefined || (field === 'acPrice' && value === null)) continue;
    if (value === null || (typeof value === 'string' && !value.trim())
      || !Number.isFinite(Number(value)) || Number(value) < 0) {
      return `${field} must be a non-negative number.`;
    }
  }
  for (const [field, value] of Object.entries({ acPricingEnabled, nonAcPricingEnabled })) {
    if (value !== undefined && typeof value !== 'boolean') {
      return `${field} must be a boolean.`;
    }
  }
  if (nonAcPricingEnabled === true && nonAcPrice === undefined && price === undefined
    && currentItem?.nonAcPrice == null && currentItem?.price == null) {
    return 'A Non-AC price is required when Non-AC pricing is enabled.';
  }
  return null;
};

const getMenuItemTaxPercent = (body) => {
  const value = body.taxPercent ?? body.taxRate;
  if (value === undefined) return undefined;
  const taxPercent = Number(value);
  return Number.isFinite(taxPercent) && taxPercent >= 0 && taxPercent <= 100
    ? taxPercent
    : null;
};

const foodAndBeverageTaxPercent = async (hotelId) => {
  const hotel = await Hotel.findById(hotelId).select('fbTaxPercent').lean();
  const taxPercent = Number(hotel?.fbTaxPercent);
  return Number.isFinite(taxPercent) && taxPercent >= 0 && taxPercent <= 100
    ? taxPercent
    : 0;
};

const foodAndBeverageTaxAmount = (subtotal, taxPercent) => (
  Math.round(Number(subtotal || 0) * (Number(taxPercent || 0) / 100) * 100) / 100
);

const validateMenuItemDiscount = (discount, currentItem = null) => {
  const discountType = discount.discountType ?? currentItem?.discountType ?? 'none';
  const discountValue = discount.discountValue ?? currentItem?.discountValue ?? 0;
  if (!['none', 'percentage', 'flat'].includes(discountType)) {
    return 'Discount type must be none, percentage, or flat.';
  }
  if (!Number.isFinite(Number(discountValue)) || Number(discountValue) < 0) {
    return 'Discount value must be a non-negative number.';
  }
  if (discountType === 'percentage' && Number(discountValue) > 100) {
    return 'Percentage discount cannot exceed 100%.';
  }
  return null;
};

const getMenuItemDiscountAmount = (menuItem, unitPrice, quantity) => {
  const discountType = menuItem.discountType || 'none';
  const discountValue = Number(menuItem.discountValue || 0);
  if (discountType === 'percentage') {
    return Math.round(unitPrice * quantity * (discountValue / 100) * 100) / 100;
  }
  if (discountType === 'flat') {
    return Math.round(Math.min(unitPrice, discountValue) * quantity * 100) / 100;
  }
  return 0;
};

export const getTables = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;

    if (req.query.includeInactive === 'true' && !['hotel_admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only hotel administrators can view inactive tables.' });
    }

    const tableFilter = { hotelId: req.hotelId, propertyId };
    if (req.query.includeInactive !== 'true') tableFilter.isActive = true;
    const tables = await RestaurantTable.find(tableFilter)
      .sort({ tableNumber: 1 })
      .lean();
    const data = tables.map((table) => ({
      ...table,
      currentStatus: table.activeOrderId ? 'occupied' : table.status
    }));

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const createTable = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;

    const capacity = Number(req.body.capacity ?? 4);
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const diningType = req.body.diningType ?? 'non_ac';
    if (!Number.isInteger(capacity) || capacity < 1) {
      return res.status(400).json({ success: false, message: 'Table capacity must be a positive whole number.' });
    }
    if (!['ac', 'non_ac'].includes(diningType)) {
      return res.status(400).json({ success: false, message: 'Table dining type must be ac or non_ac.' });
    }

    let table;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const lastTable = await RestaurantTable.findOne({ hotelId: req.hotelId, propertyId })
        .sort({ tableNumber: -1 })
        .select('tableNumber')
        .lean();

      try {
        table = await RestaurantTable.create({
          hotelId: req.hotelId,
          propertyId,
          tableNumber: (lastTable?.tableNumber || 0) + 1,
          name,
          capacity,
          diningType,
          status: 'available'
        });
        break;
      } catch (err) {
        if (err.code !== 11000 || attempt === 4) throw err;
      }
    }

    await logAudit({
      hotelId: req.hotelId,
      action: 'CREATE_RESTAURANT_TABLE',
      entity: 'RestaurantTable',
      entityId: table._id,
      details: { tableNumber: table.tableNumber, propertyId: String(propertyId) },
      req
    });

    res.status(201).json({ success: true, data: table });
  } catch (err) {
    next(err);
  }
};

export const updateTable = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;

    const updates = {};
    if (req.body.name !== undefined) {
      if (typeof req.body.name !== 'string') {
        return res.status(400).json({ success: false, message: 'Table name must be text.' });
      }
      updates.name = req.body.name.trim();
    }
    if (req.body.capacity !== undefined) {
      const capacity = Number(req.body.capacity);
      if (!Number.isInteger(capacity) || capacity < 1) {
        return res.status(400).json({ success: false, message: 'Table capacity must be a positive whole number.' });
      }
      updates.capacity = capacity;
    }
    if (req.body.diningType !== undefined) {
      if (!['ac', 'non_ac'].includes(req.body.diningType)) {
        return res.status(400).json({ success: false, message: 'Table dining type must be ac or non_ac.' });
      }
      updates.diningType = req.body.diningType;
    }
    if (req.body.status !== undefined) {
      if (!['available', 'reserved'].includes(req.body.status)) {
        return res.status(400).json({ success: false, message: 'Table status must be available or reserved.' });
      }
      updates.status = req.body.status;
    }
    if (req.body.isActive !== undefined) {
      if (typeof req.body.isActive !== 'boolean') {
        return res.status(400).json({ success: false, message: 'isActive must be a boolean.' });
      }
      updates.isActive = req.body.isActive;
    }

    const filter = { _id: req.params.id, hotelId: req.hotelId, propertyId };
    if (updates.isActive === false || updates.diningType !== undefined) filter.activeOrderId = null;
    const table = await RestaurantTable.findOneAndUpdate(filter, { $set: updates }, {
      new: true,
      runValidators: true
    });
    if (!table) {
      return res.status(404).json({
        success: false,
        message: 'Table not found or its type/availability cannot be changed while an order is active.'
      });
    }

    await logAudit({
      hotelId: req.hotelId,
      action: 'UPDATE_RESTAURANT_TABLE',
      entity: 'RestaurantTable',
      entityId: table._id,
      details: updates,
      req
    });

    res.json({ success: true, data: table });
  } catch (err) {
    next(err);
  }
};

export const getMenu = async (req, res, next) => {
  try {
    const propertyId = req.propertyId || req.user?.propertyId
      || (req.user?.role === 'super_admin' ? req.query.propertyId : null);
    const includeUnavailable = req.query.includeUnavailable === 'true';
    if (includeUnavailable && !['hotel_admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only hotel administrators can view unavailable menu items.'
      });
    }

    const categories = await MenuCategory.find({ hotelId: req.hotelId, isActive: true }).sort({ displayOrder: 1 });
    const itemFilter = { hotelId: req.hotelId };
    if (!includeUnavailable) itemFilter.isAvailable = true;
    const items = await MenuItem.find(itemFilter).populate('categoryId').lean();
    const batchRecipes = mongoose.isValidObjectId(propertyId) ? await InventoryRecipe.find({
      hotelId: req.hotelId,
      propertyId,
      menuItemId: { $in: items.map((item) => item._id) },
      isActive: true,
      productionMode: 'batch_production'
    }).select('menuItemId').lean() : [];
    const batchItemIds = batchRecipes.map((recipe) => recipe.menuItemId);
    const portionAvailability = batchItemIds.length ? await ProductionBatch.aggregate([
      {
        $match: {
          hotelId: req.hotelId,
          propertyId,
          menuItemId: { $in: batchItemIds },
          status: 'active',
          availableQuantity: { $gt: 0 },
          $or: [{ expiryDate: null }, { expiryDate: { $gt: new Date() } }]
        }
      },
      { $group: { _id: '$menuItemId', availablePreparedPortions: { $sum: '$availableQuantity' } } }
    ]) : [];
    const availableByMenuItem = new Map(portionAvailability.map((entry) => [
      String(entry._id),
      Number(entry.availablePreparedPortions || 0)
    ]));
    const batchItemIdSet = new Set(batchItemIds.map(String));
    const menuItems = items.map((item) => ({
      ...item,
      fulfillmentSource: batchItemIdSet.has(String(item._id)) ? 'batch_production' : 'made_to_order',
      availablePreparedPortions: availableByMenuItem.get(String(item._id)) || 0
    }));

    res.json({
      success: true,
      data: {
        categories,
        items: menuItems
      }
    });
  } catch (err) {
    next(err);
  }
};

export const createCategory = async (req, res, next) => {
  try {
    const category = await MenuCategory.create({
      ...req.body,
      hotelId: req.hotelId
    });
    res.status(201).json({ success: true, data: category });
  } catch (err) {
    next(err);
  }
};

export const updateCategory = async (req, res, next) => {
  try {
    const category = await MenuCategory.findOneAndUpdate(
      { _id: req.params.id, hotelId: req.hotelId },
      req.body,
      { new: true }
    );
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found.' });
    }
    res.json({ success: true, data: category });
  } catch (err) {
    next(err);
  }
};

export const createMenuItem = async (req, res, next) => {
  try {
    const taxPercent = getMenuItemTaxPercent(req.body);
    if (taxPercent === null) {
      return res.status(400).json({ success: false, message: 'Tax rate must be between 0 and 100 percent.' });
    }
    const pricingError = validateMenuItemPricing(req.body);
    if (pricingError) {
      return res.status(400).json({ success: false, message: pricingError });
    }
    const discountError = validateMenuItemDiscount(req.body);
    if (discountError) {
      return res.status(400).json({ success: false, message: discountError });
    }
    const legacyPrice = req.body.nonAcPrice ?? req.body.price ?? 0;
    const item = await MenuItem.create({
      ...req.body,
      price: legacyPrice,
      nonAcPrice: req.body.nonAcPrice ?? (req.body.price !== undefined ? req.body.price : null),
      ...(taxPercent !== undefined ? { taxPercent } : {}),
      hotelId: req.hotelId
    });
    res.status(201).json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
};

export const updateMenuItem = async (req, res, next) => {
  try {
    const taxPercent = getMenuItemTaxPercent(req.body);
    if (taxPercent === null) {
      return res.status(400).json({ success: false, message: 'Tax rate must be between 0 and 100 percent.' });
    }
    const currentItem = await MenuItem.findOne({ _id: req.params.id, hotelId: req.hotelId });
    if (!currentItem) {
      return res.status(404).json({ success: false, message: 'Menu item not found.' });
    }
    const pricingError = validateMenuItemPricing(req.body, currentItem);
    if (pricingError) {
      return res.status(400).json({ success: false, message: pricingError });
    }
    const discountError = validateMenuItemDiscount(req.body, currentItem);
    if (discountError) {
      return res.status(400).json({ success: false, message: discountError });
    }
    const updates = { ...req.body };
    delete updates.taxRate;
    if (taxPercent !== undefined) updates.taxPercent = taxPercent;
    if (req.body.nonAcPrice !== undefined) updates.price = Number(req.body.nonAcPrice);
    else if (req.body.price !== undefined && currentItem.nonAcPricingEnabled !== false) {
      updates.nonAcPrice = Number(req.body.price);
    }
    const item = await MenuItem.findOneAndUpdate(
      { _id: req.params.id, hotelId: req.hotelId },
      updates,
      { new: true, runValidators: true }
    ).populate('categoryId');
    res.json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
};

export const getOrders = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;
    const { status, orderType } = req.query;
    const filter = { hotelId: req.hotelId, propertyId };

    if (status && status !== 'all') filter.status = status;
    if (orderType && orderType !== 'all') filter.orderType = orderType;

    const orders = await FoodOrder.find(filter)
      .populate('roomId', 'roomNumber')
      .populate('tableId', 'tableNumber name')
      .populate('reservationId', 'bookingReference guestName')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: orders });
  } catch (err) {
    next(err);
  }
};

export const archivePreviousDayBills = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;

    const beforeDate = req.body?.beforeDate;
    const cutoff = new Date(beforeDate);
    if (typeof beforeDate !== 'string' || !Number.isFinite(cutoff.getTime()) || cutoff > new Date()) {
      return res.status(400).json({
        success: false,
        message: 'A valid past cutoff date is required to archive previous bills.'
      });
    }
    const result = await FoodOrder.updateMany({
      hotelId: req.hotelId,
      propertyId,
      orderType: 'dine_in',
      status: FOOD_ORDER_STATUS.SERVED,
      paymentStatus: { $in: ['paid', 'transferred_to_folio'] },
      createdAt: { $lt: cutoff },
      archivedAt: null
    }, {
      $set: { archivedAt: new Date(), archivedBy: req.user._id }
    });

    await logAudit({
      hotelId: req.hotelId,
      userId: req.user._id,
      userEmail: req.user.email,
      userRole: req.user.role,
      action: 'ARCHIVE_PREVIOUS_RESTAURANT_BILLS',
      entity: 'FoodOrder',
      details: { beforeDate: cutoff, archivedCount: result.modifiedCount },
      req
    });

    res.json({
      success: true,
      message: `${result.modifiedCount} closed bill${result.modifiedCount === 1 ? '' : 's'} archived. Unpaid bills were not changed.`,
      data: { archivedCount: result.modifiedCount }
    });
  } catch (err) {
    next(err);
  }
};

export const restoreArchivedBill = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;

    const order = await FoodOrder.findOneAndUpdate({
      _id: req.params.id,
      hotelId: req.hotelId,
      propertyId,
      orderType: 'dine_in',
      archivedAt: { $ne: null }
    }, {
      $set: { archivedAt: null, archivedBy: null }
    }, { new: true });

    if (!order) {
      return res.status(404).json({ success: false, message: 'Archived table bill not found.' });
    }

    await logAudit({
      hotelId: req.hotelId,
      userId: req.user._id,
      userEmail: req.user.email,
      userRole: req.user.role,
      action: 'RESTORE_ARCHIVED_RESTAURANT_BILL',
      entity: 'FoodOrder',
      entityId: order._id,
      details: { orderNumber: order.orderNumber },
      req
    });

    res.json({ success: true, message: 'Bill restored to the active table bills.', data: order });
  } catch (err) {
    next(err);
  }
};

const appendItemsToOpenTableOrder = async ({ req, propertyId, table, orderItems, diningType }) => {
  const result = await runInventoryTransaction(async (session) => {
    const existing = await FoodOrder.findOne({
      _id: table.activeOrderId,
      hotelId: req.hotelId,
      propertyId,
      tableId: table._id,
      orderType: 'dine_in',
      paymentStatus: 'unpaid',
      status: { $ne: FOOD_ORDER_STATUS.CANCELLED }
    }).session(session);
    if (!existing) {
      return {
        error: {
          status: 409,
          message: 'This table bill is already closed. Refresh and choose the table again.'
        }
      };
    }
    if ((existing.diningType || 'non_ac') !== diningType) {
      return {
        error: {
          status: 409,
          message: `This table is already using ${existing.diningType === 'ac' ? 'AC' : 'Non-AC'} pricing.`
        }
      };
    }

    const startLineIndex = existing.items.length;
    const items = [...existing.items.map((item) => item.toObject()), ...orderItems];
    const subtotal = Math.round(items.reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
    const addedMenuDiscount = Math.round(orderItems.reduce(
      (sum, item) => sum + Number(item.menuDiscountAmount || 0), 0
    ) * 100) / 100;
    const discountAmount = Math.round((Number(existing.discountAmount || 0) + addedMenuDiscount) * 100) / 100;
    const taxPercent = await foodAndBeverageTaxPercent(req.hotelId);
    const taxAmount = foodAndBeverageTaxAmount(subtotal, taxPercent);
    const existingMenuDiscount = Math.round(existing.items.reduce(
      (sum, item) => sum + Number(item.menuDiscountAmount || 0), 0
    ) * 100) / 100;
    const manualDiscountAmount = Math.max(
      0,
      Number(existing.discountAmount || 0) - existingMenuDiscount
    );
    const totalAmount = Math.round((subtotal - discountAmount + taxAmount) * 100) / 100;
    const nextStatus = existing.status === FOOD_ORDER_STATUS.SERVED
      ? FOOD_ORDER_STATUS.PENDING
      : existing.status;

    const updated = await FoodOrder.findOneAndUpdate({
      _id: existing._id,
      hotelId: req.hotelId,
      propertyId,
      paymentStatus: 'unpaid',
      status: existing.status,
      $expr: { $eq: [{ $size: '$items' }, existing.items.length] }
    }, {
      $set: {
        items,
        subtotal,
        taxAmount,
        discountAmount,
        manualDiscountAmount,
        totalAmount,
        status: nextStatus,
        preparedFoodDeductedAt: null
      }
    }, { new: true, session });

    if (!updated) {
      return {
        error: {
          status: 409,
          message: 'This table order changed. Refresh and add the items again.'
        }
      };
    }
    await reservePreparedFoodForOrder(updated, session, req.user._id, startLineIndex);
    await updated.save({ session });
    return { order: updated };
  });
  if (result.error) return result;
  const { order } = result;

  await notifyRoles({
    hotelId: req.hotelId,
    roles: ['restaurant_staff'],
    title: 'Items added to a table',
    message: `More items were added to ${order.tableNumber || `Table ${table.tableNumber}`} (${order.orderNumber}).`,
    module: 'restaurant',
    eventType: 'restaurant_order_items_added',
    relatedRecordId: order._id,
    priority: 'medium',
    link: '/restaurant',
    eventId: `restaurant-order-items-added:${order._id}:${order.items.length}`
  });

  return { order };
};

export const createOrder = async (req, res, next) => {
  let lockedTableId = null;
  let activeOrderId = null;
  let createdOrderId = null;
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;
    const {
      orderType = 'dine_in',
      diningType: requestedDiningType = 'non_ac',
      tableId,
      roomId = null,
      reservationId = null,
      items, // [{ menuItemId, quantity, specialInstructions }]
      discountAmount = 0
    } = req.body;

    if (!['dine_in', 'room_service', 'takeaway'].includes(orderType)) {
      return res.status(400).json({ success: false, message: 'Invalid restaurant order type.' });
    }
    if (!['ac', 'non_ac'].includes(requestedDiningType)) {
      return res.status(400).json({ success: false, message: 'Invalid restaurant dining type.' });
    }
    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one item is required.' });
    }
    if (orderType === 'dine_in' && !tableId) {
      return res.status(400).json({ success: false, message: 'Select a restaurant table for dine-in orders.' });
    }
    if (orderType === 'dine_in' && !mongoose.isValidObjectId(tableId)) {
      return res.status(400).json({ success: false, message: 'Select a valid restaurant table.' });
    }

    let selectedDineInTable = null;
    let diningType = requestedDiningType;
    if (orderType === 'dine_in') {
      selectedDineInTable = await RestaurantTable.findOne({
        _id: tableId,
        hotelId: req.hotelId,
        propertyId,
        isActive: true
      });
      if (!selectedDineInTable) {
        return res.status(409).json({
          success: false,
          message: 'This table is unavailable or already assigned to an active order.'
        });
      }
      diningType = selectedDineInTable.diningType || 'non_ac';
      if (selectedDineInTable.activeOrderId) {
        const activeOrder = await FoodOrder.findOne({
          _id: selectedDineInTable.activeOrderId,
          hotelId: req.hotelId,
          propertyId
        }).select('diningType items.diningType').lean();
        diningType = activeOrder?.diningType || activeOrder?.items?.[0]?.diningType || diningType;
      }
    }

    let subtotal = 0;
    let menuDiscountTotal = 0;
    const orderItems = [];
    const batchRecipes = await InventoryRecipe.find({
      hotelId: req.hotelId,
      propertyId,
      menuItemId: { $in: items.map((item) => item.menuItemId).filter(mongoose.isValidObjectId) },
      isActive: true,
      productionMode: 'batch_production'
    }).select('menuItemId').lean();
    const batchRecipeMenuItemIds = new Set(batchRecipes.map((recipe) => String(recipe.menuItemId)));

    for (const item of items) {
      const menuItem = await MenuItem.findOne({ _id: item.menuItemId, hotelId: req.hotelId });
      if (!menuItem) {
        return res.status(400).json({ success: false, message: `Menu item not found: ${item.menuItemId}` });
      }

      const unitPrice = getMenuItemPrice(menuItem, diningType);
      if (unitPrice === null) {
        return res.status(400).json({
          success: false,
          message: `${menuItem.name} is not configured for ${diningType === 'ac' ? 'AC' : 'Non-AC'} pricing.`
        });
      }

      const itemTotal = Math.round(unitPrice * item.quantity * 100) / 100;
      subtotal += itemTotal;
      const menuDiscountAmount = getMenuItemDiscountAmount(menuItem, unitPrice, item.quantity);
      menuDiscountTotal += menuDiscountAmount;

      orderItems.push({
        menuItemId: menuItem._id,
        name: menuItem.name,
        quantity: item.quantity,
        unitPrice,
        unitPriceSnapshot: unitPrice,
        diningType,
        menuDiscountType: menuItem.discountType || 'none',
        menuDiscountValue: Number(menuItem.discountValue || 0),
        menuDiscountAmount,
        amount: itemTotal,
        fulfillmentSource: batchRecipeMenuItemIds.has(String(menuItem._id))
          ? 'batch_production'
          : 'made_to_order',
        specialInstructions: item.specialInstructions || '',
        ingredientSubstitutions: item.ingredientSubstitutions || []
      });
    }

    const manualDiscountAmount = Number(discountAmount);
    if (!Number.isFinite(manualDiscountAmount) || manualDiscountAmount < 0) {
      return res.status(400).json({ success: false, message: 'Discount must be a non-negative number.' });
    }
    subtotal = Math.round(subtotal * 100) / 100;
    menuDiscountTotal = Math.round(menuDiscountTotal * 100) / 100;
    const totalDiscountAmount = Math.round((menuDiscountTotal + manualDiscountAmount) * 100) / 100;
    if (totalDiscountAmount > subtotal) {
      return res.status(400).json({ success: false, message: 'Discount cannot exceed the item subtotal.' });
    }
    const taxPercent = await foodAndBeverageTaxPercent(req.hotelId);
    const taxAmount = foodAndBeverageTaxAmount(subtotal, taxPercent);
    const totalAmount = Math.round((subtotal - totalDiscountAmount + taxAmount) * 100) / 100;

    let roomNumber = '';
    let guestName = '';
    let guestId = null;

    if (roomId) {
      const room = await Room.findById(roomId);
      if (!room || String(room.hotelId) !== String(req.hotelId) || String(room.propertyId) !== String(propertyId)) {
        return res.status(400).json({ success: false, message: 'Room is not part of this restaurant property.' });
      }
      roomNumber = room.roomNumber;
    }

    if (reservationId) {
      const resv = await Reservation.findOne({ _id: reservationId, hotelId: req.hotelId, propertyId });
      if (!resv) {
        return res.status(400).json({ success: false, message: 'Reservation is not part of this restaurant property.' });
      }
      guestName = resv.guestName;
      guestId = resv.guestId;
    }

    let table = null;
    if (orderType === 'dine_in') {
      const existingTable = selectedDineInTable;

      if (existingTable.activeOrderId) {
        const appended = await appendItemsToOpenTableOrder({
          req,
          propertyId,
          table: existingTable,
          orderItems,
          diningType
        });
        if (appended.error) {
          return res.status(appended.error.status).json({
            success: false,
            message: appended.error.message
          });
        }
        return res.status(200).json({
          success: true,
          message: 'Items added to the open table order.',
          data: appended.order
        });
      }

      if (existingTable.status !== 'available') {
        return res.status(409).json({
          success: false,
          message: 'This table is unavailable or already assigned to an active order.'
        });
      }

      table = existingTable.toObject();
      activeOrderId = new mongoose.Types.ObjectId();
      const lockedTable = await RestaurantTable.findOneAndUpdate({
        _id: existingTable._id,
        hotelId: req.hotelId,
        propertyId,
        isActive: true,
        status: 'available',
        activeOrderId: null
      }, {
        $set: { activeOrderId }
      }, { new: true });

      if (!lockedTable) {
        return res.status(409).json({
          success: false,
          message: 'This table was just assigned to another order. Select a different table.'
        });
      }
      lockedTableId = lockedTable._id;
    }

    const orderNumber = generateReference('ORD');
    let order = await FoodOrder.create({
      _id: activeOrderId || new mongoose.Types.ObjectId(),
      hotelId: req.hotelId,
      propertyId,
      orderNumber,
      orderType,
      diningType,
      tableId: table?._id || null,
      tableNumber: table ? `Table ${table.tableNumber}` : '',
      tableNameSnapshot: table?.name || '',
      roomId,
      roomNumber,
      reservationId,
      guestId,
      guestName,
      items: orderItems,
      subtotal,
      taxAmount,
      discountAmount: totalDiscountAmount,
      manualDiscountAmount,
      totalAmount,
      status: FOOD_ORDER_STATUS.PENDING,
      paymentStatus: 'unpaid',
      createdBy: req.user._id
    });
    createdOrderId = order._id;
    order = await runInventoryTransaction(async (session) => {
      const current = await FoodOrder.findOne({
        _id: order._id,
        hotelId: req.hotelId,
        propertyId
      }).session(session);
      if (!current) throw Object.assign(new Error('Restaurant order could not be reloaded for stock reservation.'), { statusCode: 409 });
      await reservePreparedFoodForOrder(current, session, req.user._id);
      await current.save({ session });
      return current;
    });
    createdOrderId = null;
    lockedTableId = null;

    await notifyRoles({
      hotelId: req.hotelId,
      roles: ['restaurant_staff'],
      title: 'New restaurant order',
      message: `Order ${order.orderNumber} is ready for kitchen preparation.`,
      module: 'restaurant',
      eventType: 'restaurant_order_created',
      relatedRecordId: order._id,
      priority: 'medium',
      link: '/restaurant',
      eventId: `restaurant-order-created:${order._id}`
    });

    res.status(201).json({
      success: true,
      message: 'Restaurant order placed successfully.',
      data: order
    });
  } catch (err) {
    if (createdOrderId) {
      await FoodOrder.deleteOne({ _id: createdOrderId, hotelId: req.hotelId });
    }
    if (lockedTableId && activeOrderId) {
      await RestaurantTable.updateOne(
        { _id: lockedTableId, activeOrderId },
        { $set: { activeOrderId: null } }
      );
    }
    next(err);
  }
};

export const updateOrderStatus = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;
    const { status } = req.body;
    const transitions = {
      [FOOD_ORDER_STATUS.PENDING]: [FOOD_ORDER_STATUS.ACCEPTED, FOOD_ORDER_STATUS.PREPARING, FOOD_ORDER_STATUS.CANCELLED],
      [FOOD_ORDER_STATUS.ACCEPTED]: [FOOD_ORDER_STATUS.PREPARING, FOOD_ORDER_STATUS.CANCELLED],
      [FOOD_ORDER_STATUS.PREPARING]: [FOOD_ORDER_STATUS.READY, FOOD_ORDER_STATUS.CANCELLED],
      [FOOD_ORDER_STATUS.READY]: [FOOD_ORDER_STATUS.SERVED, FOOD_ORDER_STATUS.CANCELLED],
      [FOOD_ORDER_STATUS.SERVED]: [],
      [FOOD_ORDER_STATUS.CANCELLED]: []
    };
    const updated = await runInventoryTransaction(async (session) => {
      const order = await FoodOrder.findOne({
        _id: req.params.id,
        hotelId: req.hotelId,
        propertyId
      }).session(session);
      if (!order) {
        throw Object.assign(new Error('Order not found.'), { statusCode: 404 });
      }
      if (!transitions[order.status]?.includes(status)) {
        throw Object.assign(new Error(`Order cannot transition from ${order.status} to ${status}.`), { statusCode: 400 });
      }

      const settings = await InventorySettings.findOne({
        hotelId: req.hotelId,
        propertyId
      }).session(session);
      const deductionStatus = (settings?.recipeDeductionStage || 'prepared') === 'served'
        ? FOOD_ORDER_STATUS.SERVED
        : FOOD_ORDER_STATUS.READY;
      if (status === deductionStatus) {
        await consumeRecipesForOrder(order, session, { skipEmpty: true, recordedBy: req.user._id });
      }
      if (status === FOOD_ORDER_STATUS.SERVED) {
        await consumePreparedFoodForOrder(order, session, req.user._id);
      }
      if (status === FOOD_ORDER_STATUS.CANCELLED) {
        await releasePreparedFoodReservationsForOrder(order, session, req.user._id);
        await reverseRecipeConsumptionForOrder(order, session, req.user._id);
      }

      order.status = status;
      await order.save({ session });
      return order;
    });

    if (updated.tableId && (status === FOOD_ORDER_STATUS.CANCELLED
      || (status === FOOD_ORDER_STATUS.SERVED && ['paid', 'transferred_to_folio'].includes(updated.paymentStatus)))) {
      await RestaurantTable.updateOne(
        { _id: updated.tableId, hotelId: req.hotelId, propertyId, activeOrderId: updated._id },
        { $set: { activeOrderId: null } }
      );
    }

    if ([FOOD_ORDER_STATUS.READY, FOOD_ORDER_STATUS.CANCELLED].includes(status)) {
      await notifyRoles({
        hotelId: req.hotelId,
        roles: ['restaurant_staff', 'hotel_admin'],
        title: status === FOOD_ORDER_STATUS.READY ? 'Order ready' : 'Order cancelled',
        message: `Restaurant order ${updated.orderNumber} is ${status}.`,
        module: 'restaurant',
        eventType: `restaurant_order_${status}`,
        relatedRecordId: updated._id,
        priority: status === FOOD_ORDER_STATUS.CANCELLED ? 'high' : 'medium',
        link: '/restaurant',
        eventId: `restaurant-order-${status}:${updated._id}`
      });
    }

    res.json({ success: true, message: `Order status updated to ${status}.`, data: updated });
  } catch (err) {
    next(err);
  }
};

export const updateBillAmounts = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;

    const { itemUnitPrices = {}, discountAmount, reason } = req.body;
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cleanReason) {
      return res.status(400).json({ success: false, message: 'A reason is required for bill modifications.' });
    }

    const order = await FoodOrder.findOne({
      _id: req.params.id,
      hotelId: req.hotelId,
      propertyId
    });
    if (!order) return res.status(404).json({ success: false, message: 'Restaurant bill not found.' });
    if (order.paymentStatus !== 'unpaid'
      || [FOOD_ORDER_STATUS.CANCELLED, FOOD_ORDER_STATUS.SERVED].includes(order.status)) {
      return res.status(409).json({ success: false, message: 'Paid or finalized restaurant bills cannot be edited directly.' });
    }

    const updates = order.items.map((item) => ({ ...item.toObject() }));
    const modificationEntries = [];
    const isItemIndexValid = (index) => Number.isInteger(index) && index >= 0 && index < updates.length;

    if (itemUnitPrices && typeof itemUnitPrices !== 'object') {
      return res.status(400).json({ success: false, message: 'itemUnitPrices must be an object keyed by item index.' });
    }

    for (const [key, rawValue] of Object.entries(itemUnitPrices || {})) {
      const index = Number(key);
      const revisedAmount = Number(rawValue);
      if (!isItemIndexValid(index)) {
        return res.status(400).json({ success: false, message: `Invalid bill item index: ${key}.` });
      }
      if (!Number.isFinite(revisedAmount) || revisedAmount < 0) {
        return res.status(400).json({ success: false, message: 'Unit prices must be zero or greater.' });
      }
      const originalAmount = updates[index].unitPrice;
      if (Math.abs(originalAmount - revisedAmount) > 0.001) {
        updates[index].unitPrice = revisedAmount;
        updates[index].amount = Math.round(revisedAmount * updates[index].quantity * 100) / 100;
        modificationEntries.push({
          field: 'unitPrice', itemIndex: index, originalAmount, revisedAmount,
          reason: cleanReason, editorId: req.user._id,
          editorName: req.user.name || req.user.email, timestamp: new Date()
        });
      }
    }

    let revisedDiscount = order.discountAmount;
    if (discountAmount !== undefined) {
      revisedDiscount = Number(discountAmount);
      if (!Number.isFinite(revisedDiscount) || revisedDiscount < 0) {
        return res.status(400).json({ success: false, message: 'Discount must be zero or greater.' });
      }
    }

    const subtotal = Math.round(updates.reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
    if (revisedDiscount > subtotal) {
      return res.status(400).json({ success: false, message: 'Discount cannot exceed the item subtotal.' });
    }
    const itemDiscountTotal = Math.round(updates.reduce(
      (sum, item) => sum + Number(item.menuDiscountAmount || 0), 0
    ) * 100) / 100;
    if (revisedDiscount < itemDiscountTotal) {
      return res.status(400).json({ success: false, message: 'Discount cannot be less than the menu item discounts.' });
    }
    if (Math.abs(order.discountAmount - revisedDiscount) > 0.001) {
      modificationEntries.push({
        field: 'discountAmount', originalAmount: order.discountAmount, revisedAmount: revisedDiscount,
        reason: cleanReason, editorId: req.user._id,
        editorName: req.user.name || req.user.email, timestamp: new Date()
      });
    }

    if (modificationEntries.length === 0) {
      return res.status(400).json({ success: false, message: 'No bill amount changes were provided.' });
    }

    const taxPercent = await foodAndBeverageTaxPercent(req.hotelId);
    const taxAmount = foodAndBeverageTaxAmount(subtotal, taxPercent);
    const totalAmount = Math.round((subtotal - revisedDiscount + taxAmount) * 100) / 100;

    order.items = updates;
    order.subtotal = subtotal;
    order.taxAmount = taxAmount;
    order.discountAmount = revisedDiscount;
    order.manualDiscountAmount = Math.round((revisedDiscount - itemDiscountTotal) * 100) / 100;
    order.totalAmount = totalAmount;
    order.amountModifications = [...order.amountModifications, ...modificationEntries];
    await order.save();

    await logAudit({
      hotelId: req.hotelId,
      action: 'UPDATE_RESTAURANT_BILL_AMOUNTS',
      entity: 'FoodOrder',
      entityId: order._id,
      details: { orderNumber: order.orderNumber, modifications: modificationEntries },
      req
    });

    const updated = await FoodOrder.findById(order._id)
      .populate('tableId', 'tableNumber name')
      .populate('amountModifications.editorId', 'name email');
    res.json({ success: true, message: 'Restaurant bill amounts updated.', data: updated });
  } catch (err) {
    next(err);
  }
};

export const settleOrder = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;

    const order = await runInventoryTransaction(async (session) => {
      const current = await FoodOrder.findOne({
        _id: req.params.id,
        hotelId: req.hotelId,
        propertyId,
        status: FOOD_ORDER_STATUS.SERVED,
        paymentStatus: 'unpaid'
      }).session(session);
      if (!current) {
        throw Object.assign(new Error('Only served, unpaid orders can be settled.'), { statusCode: 409 });
      }
      current.paymentStatus = 'paid';
      current.paymentMethod = req.body.paymentMethod || 'cash';
      current.paidAmount = current.totalAmount;
      current.paidAt = new Date();
      await current.save({ session });
      await consumeRecipesForOrder(current, session);
      const preparedFoodSales = await PreparedFoodMovement.find({
        hotelId: req.hotelId,
        propertyId,
        orderId: current._id,
        movementType: 'sale'
      }).session(session);
      for (const movement of preparedFoodSales) {
        if (!Number.isInteger(movement.orderLineIndex)) continue;
        const orderLine = current.items[movement.orderLineIndex];
        if (!orderLine) {
          throw Object.assign(new Error('A prepared-food sale is missing its restaurant order line.'), { statusCode: 409 });
        }
        movement.salesRevenue = Math.round(movement.quantity * Number(orderLine.unitPrice || 0) * 100) / 100;
        await movement.save({ session });
      }
      if (current.tableId) {
        await RestaurantTable.updateOne(
          { _id: current.tableId, hotelId: req.hotelId, propertyId, activeOrderId: current._id },
          { $set: { activeOrderId: null } },
          { session }
        );
      }
      return current;
    });

    await notifyRoles({
      hotelId: req.hotelId,
      roles: ['hotel_admin'],
      title: 'Restaurant bill settled',
      message: `Restaurant order ${order.orderNumber} was paid.`,
      module: 'restaurant',
      eventType: 'restaurant_order_paid',
      relatedRecordId: order._id,
      link: '/restaurant',
      eventId: `restaurant-order-paid:${order._id}`
    });

    res.json({ success: true, message: 'Order settled and table released.', data: order });
  } catch (err) {
    next(err);
  }
};

/**
 * Transfer restaurant charge to guest's room folio (Invoice)
 */
export const transferToRoomFolio = async (req, res, next) => {
  try {
    const propertyId = await resolveRestaurantProperty(req, res);
    if (!propertyId) return;
    const { orderId, reservationId } = req.body;

    const result = await runInventoryTransaction(async (session) => {
      const order = await FoodOrder.findOne({ _id: orderId, hotelId: req.hotelId, propertyId }).session(session);
      if (!order) throw Object.assign(new Error('Food order not found.'), { statusCode: 404 });
      if (order.isBilledToRoomFolio || order.paymentStatus !== 'unpaid'
        || order.status !== FOOD_ORDER_STATUS.SERVED) {
        throw Object.assign(new Error('Only served, unpaid orders can be transferred to a room folio once.'), { statusCode: 409 });
      }

      const reservation = await Reservation.findOne({
        _id: reservationId || order.reservationId,
        hotelId: req.hotelId,
        status: RESERVATION_STATUS.CHECKED_IN
      }).session(session);
      if (!reservation) {
        throw Object.assign(new Error('Active in-house checked-in reservation not found for folio billing.'), { statusCode: 400 });
      }

      const invoice = await Invoice.findOne({ reservationId: reservation._id, hotelId: req.hotelId }).session(session);
      if (!invoice) throw Object.assign(new Error('Invoice not found for this reservation.'), { statusCode: 404 });
      invoice.items.push({
        description: `Restaurant Order #${order.orderNumber} (${order.orderType})`,
        quantity: 1,
        unitPrice: order.totalAmount,
        amount: order.totalAmount,
        itemType: 'restaurant',
        sourceRef: order._id.toString()
      });
      invoice.subtotal = Math.round((invoice.subtotal + order.totalAmount) * 100) / 100;
      invoice.totalAmount = Math.round((invoice.totalAmount + order.totalAmount) * 100) / 100;
      invoice.balanceAmount = Math.round((invoice.totalAmount - invoice.paidAmount) * 100) / 100;
      await invoice.save({ session });

      reservation.totalAmount = Math.round((reservation.totalAmount + order.totalAmount) * 100) / 100;
      reservation.balanceAmount = Math.round((reservation.totalAmount - reservation.paidAmount) * 100) / 100;
      await reservation.save({ session });

      order.isBilledToRoomFolio = true;
      order.paymentStatus = 'transferred_to_folio';
      order.transferredAt = new Date();
      order.reservationId = reservation._id;
      await order.save({ session });
      await consumeRecipesForOrder(order, session);
      if (order.tableId) {
        await RestaurantTable.updateOne(
          { _id: order.tableId, hotelId: req.hotelId, propertyId, activeOrderId: order._id },
          { $set: { activeOrderId: null } },
          { session }
        );
      }
      return { order, invoice, reservation };
    });
    const { order, invoice, reservation } = result;

    await logAudit({
      hotelId: req.hotelId,
      action: 'FOLIO_TRANSFER',
      entity: 'FoodOrder',
      entityId: order._id,
      details: { orderNumber: order.orderNumber, bookingReference: reservation.bookingReference, amount: order.totalAmount },
      req
    });

    res.json({
      success: true,
      message: `Charge of ${formatCurrency(order.totalAmount, req.hotel?.currency || 'USD')} transferred to Room Folio (${reservation.bookingReference}).`,
      data: {
        order,
        invoice
      }
    });
  } catch (err) {
    next(err);
  }
};
