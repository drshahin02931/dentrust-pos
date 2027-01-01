'use strict';
const crypto = require('crypto');
const { getTokenSecret, verifyCustomerToken, requireCustomerAuth } = require('./customer-auth');

const ORDER_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days for receipt viewing

function r2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(input) {
  const pad = '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
}

function signOrderToken(orderId) {
  const secret = getTokenSecret();
  if (!secret || !orderId) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    oid: Number(orderId),
    iat: nowSec,
    exp: nowSec + ORDER_TOKEN_TTL_SECONDS,
  };
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`order:${encoded}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${encoded}.${sig}`;
}

function verifyOrderToken(token) {
  const secret = getTokenSecret();
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`order:${encoded}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(encoded));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.oid || !payload.exp || payload.exp <= nowSec) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function normalizePhoneDigits(p) {
  return String(p || '')
    .replace(/\D/g, '')
    .replace(/^2(?=(01\d{9}|1\d{9}))/, '')
    .replace(/^0?1/, '01')
    .trim();
}

function parseJsonSafe(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    let parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch (_) {}
    }
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function findVariantInCbv(cbv, selectedOption) {
  if (!cbv || typeof cbv !== 'object' || !selectedOption) return null;
  const target = String(selectedOption).trim().toLowerCase();
  if (!target) return null;
  for (const [k, val] of Object.entries(cbv)) {
    if (!val || typeof val !== 'object') continue;
    const label = k.includes('::') ? k.split('::').slice(1).join('::').trim() : k.trim();
    if (label.toLowerCase() === target || k.trim().toLowerCase() === target) {
      if ('stock' in val || 'sale_price' in val || 'wholesale_price' in val || 'checked' in val) {
        return val;
      }
    }
    if (!('stock' in val) && !('sale_price' in val) && !('checked' in val)) {
      for (const [subK, subV] of Object.entries(val)) {
        if (!subV || typeof subV !== 'object') continue;
        if (subK.trim().toLowerCase() === target || `${k} - ${subK}`.trim().toLowerCase() === target) {
          return subV;
        }
      }
    }
  }
  return null;
}

async function loadShippingSettings(posDb, dentrustDb) {
  let settings = null;
  try {
    const { rows: [row] } = await posDb.query(
      "SELECT value FROM store_settings WHERE key='website_shipping_settings' LIMIT 1"
    );
    if (row?.value) settings = parseJsonSafe(row.value);
  } catch (_) {}

  if (!settings) {
    try {
      const { rows: [row] } = await dentrustDb.query(
        "SELECT value FROM public.settings WHERE key='shipping_settings' LIMIT 1"
      );
      if (row?.value) settings = parseJsonSafe(row.value);
    } catch (_) {}
  }

  return {
    defaultFee: Number(settings?.defaultFee ?? 0) || 0,
    cityFees: (settings?.cityFees && typeof settings.cityFees === 'object') ? settings.cityFees : {},
    districtFees: (settings?.districtFees && typeof settings.districtFees === 'object') ? settings.districtFees : {},
  };
}

async function computeServerShippingFee({ posDb, dentrustDb, phone, city, region, street, deliveryType }) {
  const streetStr = String(street || '');
  const isPickup =
    deliveryType === 'store_pickup' ||
    deliveryType === 'pickup' ||
    streetStr.includes('استلام من مقر الشركة') ||
    streetStr.includes('الفرع الرئيسي');
  if (isPickup) return 0;

  const normPhone = normalizePhoneDigits(phone);
  if (normPhone) {
    try {
      const { rows: [cust] } = await posDb.query(
        `SELECT is_vip, customer_code FROM customers
         WHERE regexp_replace(COALESCE(phone,''), '\\D', '', 'g') LIKE '%' || $1
         LIMIT 1`,
        [normPhone.slice(-10)]
      );
      if (cust && (cust.is_vip === true || String(cust.customer_code || '').toUpperCase().startsWith('VIP'))) {
        return 0;
      }
    } catch (_) {}
  }

  const cityClean = String(city || '').trim();
  const cityLower = cityClean.toLowerCase();
  if (!cityLower) return 0;

  const shippingSettings = await loadShippingSettings(posDb, dentrustDb);
  const district = String(region || '').trim();
  if (district && shippingSettings.districtFees[district] !== undefined) {
    return r2(Math.max(0, Number(shippingSettings.districtFees[district] || 0)));
  }

  const cityMatch = Object.entries(shippingSettings.cityFees).find(
    ([k]) => k.trim().toLowerCase() === cityLower
  );
  if (cityMatch && Number(cityMatch[1]) > 0) {
    return r2(Number(cityMatch[1]));
  }

  const isAlex =
    cityLower.includes('alex') ||
    cityLower.includes('اسكندري') ||
    cityLower.includes('إسكندري');
  if (!isAlex) {
    return 150;
  }
  return r2(Math.max(0, Number(shippingSettings.defaultFee || 0)));
}

async function validatePromoOnServer(posDb, { promoCode, customerPhone, itemsSubtotal, eligiblePromoSubtotal }) {
  const cleanCode = String(promoCode || '').trim().toUpperCase();
  if (!cleanCode) return { ok: true, promo: null, discountAmount: 0 };

  const normPhone = normalizePhoneDigits(customerPhone);
  const { rows: [promo] } = await posDb.query(
    'SELECT * FROM promo_codes WHERE UPPER(code)=$1 LIMIT 1',
    [cleanCode]
  );
  if (!promo || promo.is_active === false) {
    return { ok: false, status: 400, error: 'كود الخصم غير صالح أو غير مفعّل' };
  }
  if (promo.expires_at && new Date(promo.expires_at).getTime() < Date.now()) {
    return { ok: false, status: 400, error: 'انتهت صلاحية كود الخصم' };
  }
  const maxUses = Number(promo.max_uses || 0);
  if (maxUses > 0 && Number(promo.usage_count || 0) >= maxUses) {
    return { ok: false, status: 400, error: 'تم استنفاد عدد مرات استخدام هذا الكود' };
  }
  const assignedPhone = normalizePhoneDigits(promo.customer_phone || '');
  if (assignedPhone) {
    if (!normPhone) {
      return { ok: false, status: 400, error: 'هذا الكود مخصص لعميل محدد — أدخل رقم هاتفك المسجل أولاً' };
    }
    if (assignedPhone !== normPhone) {
      return { ok: false, status: 403, error: 'هذا الكود مخصص لحساب عميل آخر' };
    }
  }
  if (promo.once_per_customer !== false && normPhone) {
    const { rows: usedRows } = await posDb.query(
      'SELECT id FROM promo_code_usages WHERE UPPER(code)=$1 AND customer_phone=$2 LIMIT 1',
      [cleanCode, normPhone]
    );
    if (usedRows.length > 0) {
      return { ok: false, status: 400, error: 'لقد قمت باستخدام هذا الكود من قبل' };
    }
    const { rows: legacyUsed } = await posDb.query(
      `SELECT s.id FROM sales s
       JOIN customers c ON c.id = s.customer_id
       WHERE UPPER(s.promo_code)=$1 AND regexp_replace(COALESCE(c.phone,''), '\\D', '', 'g') LIKE '%' || $2 LIMIT 1`,
      [cleanCode, normPhone.slice(-10)]
    ).catch(() => ({ rows: [] }));
    if (legacyUsed.length > 0) {
      return { ok: false, status: 400, error: 'لقد قمت باستخدام هذا الكود من قبل' };
    }
  }

  const excludeBulk = promo.exclude_bulk !== false;
  const baseAmount = excludeBulk ? Math.max(0, eligiblePromoSubtotal) : Math.max(0, itemsSubtotal);
  if (excludeBulk && baseAmount <= 0 && itemsSubtotal > 0) {
    return { ok: false, status: 400, error: 'كود الخصم لا يسري على منتجات الجملة (Buy in Bulk) والشحن' };
  }
  const minOrder = parseFloat(promo.min_order || 0);
  if (minOrder > 0 && baseAmount < minOrder) {
    return { ok: false, status: 400, error: `هذا الكوبون يتطلب حداً أدنى للطلب بقيمة ${minOrder} ج.م` };
  }

  let discount = 0;
  if (promo.discount_type === 'percentage') {
    discount = (baseAmount * parseFloat(promo.discount_value || 0)) / 100;
  } else {
    discount = Math.min(baseAmount, parseFloat(promo.discount_value || 0));
  }
  return { ok: true, promo, code: cleanCode, discountAmount: r2(Math.max(0, discount)) };
}

function registerWebsiteCheckoutRoutes(app, deps) {
  const { BASE, posDb, dentrustDb, webCors, processOrderPlacedSync } = deps;

  app.options(`${BASE}/api/website/checkout`, webCors);
  app.options(`${BASE}/api/website/orders/:id`, webCors);
  app.options(`${BASE}/api/website/my-orders`, webCors);

  // POST /api/website/checkout — Authoritative server-side checkout (requires verified customer Bearer token)
  app.post(`${BASE}/api/website/checkout`, webCors, requireCustomerAuth, async (req, res) => {
    const body = req.body || {};
    const customerName = String(body.customerName || body.customer_name || '').trim();
    const phone = String(body.phone || body.customer_phone || '').trim();
    const city = String(body.city || '').trim();
    const region = String(body.region || '').trim();
    const street = String(body.street || '').trim();
    const buildingNumber = String(body.buildingNumber || body.building_number || '').trim();
    const landmark = String(body.landmark || '').trim();
    const paymentMethod = String(body.paymentMethod || body.payment_method || 'cod').trim() || 'cod';
    const instapayAmount = body.instapayAmount != null ? Number(body.instapayAmount) || 0 : 0;
    const deliveryType = String(body.deliveryType || body.delivery_type || '').trim();
    const promoCodeRaw = String(body.promoCode || body.promo_code || '').trim();
    const rawLat = body.clinicLat ?? body.clinic_lat ?? null;
    const rawLng = body.clinicLng ?? body.clinic_lng ?? null;
    const clinicLat = rawLat != null && rawLat !== '' && Number.isFinite(parseFloat(rawLat)) ? parseFloat(rawLat) : null;
    const clinicLng = rawLng != null && rawLng !== '' && Number.isFinite(parseFloat(rawLng)) ? parseFloat(rawLng) : null;
    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (!customerName || !phone) {
      return res.status(400).json({ error: 'يرجى إدخال الاسم ورقم الهاتف لإتمام الطلب' });
    }
    if (rawItems.length === 0 || rawItems.length > 100) {
      return res.status(400).json({ error: 'السلة فارغة أو تحتوي على عدد غير صالح من الأصناف' });
    }

    const normalizedItems = [];
    const productIdsSet = new Set();
    for (const raw of rawItems) {
      const productId = parseInt(raw.productId ?? raw.product_id, 10);
      const quantity = parseInt(raw.quantity, 10);
      if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity <= 0 || quantity > 10000) {
        return res.status(400).json({ error: 'بيانات أحد المنتجات في السلة غير صالحة' });
      }
      const selectedOption = raw.selectedOption ?? raw.selected_option ?? null;
      normalizedItems.push({
        productId,
        quantity,
        selectedOption: selectedOption ? String(selectedOption).trim() : null,
        excludeFromBulk: Boolean(raw.excludeFromBulk),
      });
      productIdsSet.add(productId);
    }

    try {
      const productIds = Array.from(productIdsSet);
      const { rows: dbProducts } = await dentrustDb.query(
        `SELECT id, name, price, wholesale_price, wholesale_min_qty, stock, is_sold_out, is_hidden, checkbox_values
         FROM public.products
         WHERE id = ANY($1::int[])`,
        [productIds]
      );
      const productMap = new Map(dbProducts.map((p) => [Number(p.id), p]));

      // 1. Validate existence, visibility, stock, and extract variant metadata
      const combinedRequestedByKey = new Map();
      const stockLimitByKey = new Map();
      const productNameByKey = new Map();
      const bulkQtyByProduct = new Map();
      const resolvedLines = [];

      for (const item of normalizedItems) {
        const prod = productMap.get(item.productId);
        if (!prod || prod.is_hidden === true) {
          return res.status(400).json({ error: 'أحد المنتجات في السلة لم يعد متاحاً حالياً' });
        }
        if (prod.is_sold_out === true) {
          return res.status(400).json({ error: `المنتج "${prod.name}" غير متوفر حالياً` });
        }

        const cbv = parseJsonSafe(prod.checkbox_values);
        const variant = item.selectedOption ? findVariantInCbv(cbv, item.selectedOption) : null;

        const basePrice = Number(prod.price || 0);
        const variantSalePrice = variant && Number(variant.sale_price) > 0 ? Number(variant.sale_price) : null;
        const retailPrice = variantSalePrice ?? basePrice;

        const topWholesale = Number(prod.wholesale_price || 0) > 0 ? Number(prod.wholesale_price) : null;
        const variantWholesale = variant && Number(variant.wholesale_price) > 0 ? Number(variant.wholesale_price) : null;
        // Preserve per-variant pricing: if a variant has its own different sale_price and no variant wholesale_price,
        // never overwrite it with the top-level product wholesale_price.
        let effectiveWholesalePrice = null;
        if (variantWholesale != null) {
          effectiveWholesalePrice = variantWholesale;
        } else if (variantSalePrice != null && Math.abs(variantSalePrice - basePrice) > 0.001) {
          effectiveWholesalePrice = null;
        } else {
          effectiveWholesalePrice = topWholesale;
        }

        const wholesaleMinQty = Number(prod.wholesale_min_qty || 0);
        const availableStock =
          variant && variant.stock != null && !Number.isNaN(Number(variant.stock))
            ? Math.max(0, Number(variant.stock))
            : Math.max(0, Number(prod.stock ?? 0));

        const stockKey = `${item.productId}::${(item.selectedOption || '').toLowerCase()}`;
        combinedRequestedByKey.set(stockKey, (combinedRequestedByKey.get(stockKey) || 0) + item.quantity);
        stockLimitByKey.set(stockKey, availableStock);
        productNameByKey.set(stockKey, item.selectedOption ? `${prod.name} (${item.selectedOption})` : prod.name);

        if (!item.excludeFromBulk && wholesaleMinQty > 0) {
          bulkQtyByProduct.set(item.productId, (bulkQtyByProduct.get(item.productId) || 0) + item.quantity);
        }

        resolvedLines.push({
          productId: item.productId,
          productName: prod.name,
          quantity: item.quantity,
          selectedOption: item.selectedOption,
          retailPrice,
          effectiveWholesalePrice,
          wholesaleMinQty,
          excludeFromBulk: item.excludeFromBulk,
        });
      }

      // 2. Enforce combined stock cap per (productId, selectedOption)
      for (const [stockKey, reqQty] of combinedRequestedByKey.entries()) {
        const limit = stockLimitByKey.get(stockKey) ?? 0;
        if (reqQty > limit) {
          const label = productNameByKey.get(stockKey) || 'المنتج';
          return res.status(400).json({
            error: `الكمية المطلوبة من "${label}" غير متوفرة حالياً في المخزون`,
          });
        }
      }

      // 3. Compute authoritative server-side prices (mix-and-match wholesale per productId)
      let itemsSubtotal = 0;
      let eligiblePromoSubtotal = 0;
      const pricedItems = resolvedLines.map((line) => {
        const eligibleSum = bulkQtyByProduct.get(line.productId) || 0;
        const qualifiesForWholesale =
          !line.excludeFromBulk &&
          line.wholesaleMinQty > 0 &&
          line.effectiveWholesalePrice != null &&
          line.effectiveWholesalePrice > 0 &&
          eligibleSum >= line.wholesaleMinQty;

        const unitPrice = r2(qualifiesForWholesale ? line.effectiveWholesalePrice : line.retailPrice);
        const lineTotal = r2(unitPrice * line.quantity);
        itemsSubtotal = r2(itemsSubtotal + lineTotal);
        if (!qualifiesForWholesale) {
          eligiblePromoSubtotal = r2(eligiblePromoSubtotal + lineTotal);
        }
        return {
          productId: line.productId,
          productName: line.productName,
          quantity: line.quantity,
          unitPrice,
          selectedOption: line.selectedOption,
        };
      });

      // 4. Validate promo code server-side
      const promoResult = await validatePromoOnServer(posDb, {
        promoCode: promoCodeRaw,
        customerPhone: phone,
        itemsSubtotal,
        eligiblePromoSubtotal,
      });
      if (!promoResult.ok) {
        return res.status(promoResult.status || 400).json({ error: promoResult.error });
      }
      const appliedPromoCode = promoResult.promo ? promoResult.code : null;
      const discountAmount = promoResult.discountAmount || 0;

      // 5. Compute shipping fee server-side
      const shippingFee = await computeServerShippingFee({
        posDb,
        dentrustDb,
        phone,
        city,
        region,
        street,
        deliveryType,
      });

      const finalTotal = r2(Math.max(0, itemsSubtotal - discountAmount) + shippingFee);

      // 6. Insert atomically into public.orders + public.order_items
      const dtClient = await dentrustDb.connect();
      let createdOrder;
      try {
        await dtClient.query('BEGIN');
        const { rows: [orderRow] } = await dtClient.query(
          `INSERT INTO public.orders
             (customer_name, phone, city, region, street, building_number, landmark,
              total_price, shipping_fee, payment_method, instapay_amount, promo_code, discount_amount, clinic_lat, clinic_lng, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'pending')
           RETURNING *`,
          [
            customerName,
            phone,
            city,
            region,
            street,
            buildingNumber,
            landmark,
            finalTotal,
            shippingFee,
            paymentMethod,
            instapayAmount,
            appliedPromoCode,
            discountAmount,
            clinicLat,
            clinicLng,
          ]
        );
        createdOrder = orderRow;

        for (const it of pricedItems) {
          await dtClient.query(
            `INSERT INTO public.order_items
               (order_id, product_id, product_name, quantity, unit_price, selected_option)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [
              createdOrder.id,
              it.productId,
              it.productName,
              it.quantity,
              it.unitPrice,
              it.selectedOption,
            ]
          );
        }
        await dtClient.query('COMMIT');
      } catch (txErr) {
        await dtClient.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        dtClient.release();
      }

      // 7. Sync into POS (alert, sales, stock deduction, loyalty points, promo usage)
      if (typeof processOrderPlacedSync === 'function') {
        try {
          await processOrderPlacedSync({
            dentrust_order_id: String(createdOrder.id),
            customer_name: customerName,
            customer_phone: phone,
            customer_city: city,
            customer_region: region,
            customer_street: street,
            customer_building: buildingNumber,
            customer_landmark: landmark,
            total_amount: finalTotal,
            delivery_amount: shippingFee,
            delivery_type: deliveryType,
            payment_method: paymentMethod,
            promo_code: appliedPromoCode,
            discount_amount: discountAmount,
            clinic_lat: clinicLat,
            clinic_lng: clinicLng,
            items: pricedItems.map((it) => ({
              product_id: it.productId,
              product_name: it.productName,
              quantity: it.quantity,
              unit_price: it.unitPrice,
              selected_option: it.selectedOption,
            })),
          });
        } catch (syncErr) {
          console.error('[website-checkout] POS sync warning:', syncErr.message);
        }
      }

      // 7b. Persist this clinic's GPS pin into customers.addresses (update matching clinic or add new, never overwrite other clinics!)
      if (req.authCustomerId && street) {
        try {
          const { rows: [custRow] } = await posDb.query(
            'SELECT addresses FROM customers WHERE id = $1 LIMIT 1',
            [req.authCustomerId]
          );
          let addrList = [];
          try {
            const parsed = typeof custRow?.addresses === 'string'
              ? JSON.parse(custRow.addresses || '[]')
              : (Array.isArray(custRow?.addresses) ? custRow.addresses : []);
            if (Array.isArray(parsed)) addrList = parsed;
          } catch (_) {}

          const normKey = (c, r, d) =>
            `${String(c || '').trim().toLowerCase()}|${String(r || '').trim().toLowerCase()}|${String(d || '').trim().toLowerCase().replace(/\s+/g, ' ')}`;
          const targetKey = normKey(city, region, street);
          const matchIdx = addrList.findIndex(
            (a) => normKey(a.city, a.region, a.details || a.address) === targetKey
          );

          if (matchIdx !== -1) {
            if (clinicLat != null && clinicLng != null) {
              addrList[matchIdx] = { ...addrList[matchIdx], lat: clinicLat, lng: clinicLng };
              await posDb.query('UPDATE customers SET addresses = $1 WHERE id = $2', [JSON.stringify(addrList), req.authCustomerId]);
            }
          } else {
            addrList.push({
              id: `addr_${Date.now()}`,
              title: addrList.length === 0 ? 'العيادة الرئيسية' : `عيادة ${addrList.length + 1}`,
              label: addrList.length === 0 ? 'العيادة الرئيسية' : `عيادة ${addrList.length + 1}`,
              city,
              region,
              details: street,
              address: [city, region, street].filter(Boolean).join(' - '),
              ...(clinicLat != null && clinicLng != null ? { lat: clinicLat, lng: clinicLng } : {}),
              is_default: addrList.length === 0,
            });
            await posDb.query('UPDATE customers SET addresses = $1 WHERE id = $2', [JSON.stringify(addrList), req.authCustomerId]);
          }
        } catch (addrSyncErr) {
          console.warn('[website-checkout] address GPS sync notice:', addrSyncErr.message);
        }
      }

      const orderToken = signOrderToken(createdOrder.id);
      return res.status(201).json({
        id: createdOrder.id,
        customerName: createdOrder.customer_name,
        phone: createdOrder.phone,
        city: createdOrder.city,
        region: createdOrder.region,
        street: createdOrder.street,
        buildingNumber: createdOrder.building_number || '',
        landmark: createdOrder.landmark || '',
        items: pricedItems,
        totalPrice: Number(createdOrder.total_price),
        shippingFee: Number(createdOrder.shipping_fee || 0),
        discountAmount: Number(createdOrder.discount_amount || 0),
        promoCode: createdOrder.promo_code || null,
        paymentMethod: createdOrder.payment_method || paymentMethod,
        instapayAmount: Number(createdOrder.instapay_amount || 0),
        clinicLat: createdOrder.clinic_lat != null ? Number(createdOrder.clinic_lat) : null,
        clinicLng: createdOrder.clinic_lng != null ? Number(createdOrder.clinic_lng) : null,
        status: createdOrder.status || 'pending',
        createdAt: createdOrder.created_at || new Date().toISOString(),
        orderToken,
      });
    } catch (err) {
      console.error('[POST /api/website/checkout Error]:', err);
      return res.status(500).json({ error: 'حدث خطأ أثناء إتمام الطلب، حاول مرة أخرى' });
    }
  });

  // GET /api/website/orders/:id — Protected by signed orderToken or logged-in owner Bearer token
  app.get(`${BASE}/api/website/orders/:id`, webCors, async (req, res) => {
    const orderId = parseInt(req.params.id, 10);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return res.status(400).json({ error: 'رقم الطلب غير صالح' });
    }

    const rawOrderToken = String(req.query.token || req.headers['x-order-token'] || '').trim();
    const authHeader = String(req.headers.authorization || '');
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    const orderTokenPayload = rawOrderToken ? verifyOrderToken(rawOrderToken) : null;
    const customerTokenPayload = bearerToken ? verifyCustomerToken(bearerToken) : null;

    const authorizedByOrderToken = Boolean(orderTokenPayload && Number(orderTokenPayload.oid) === orderId);
    if (!authorizedByOrderToken && !customerTokenPayload) {
      return res.status(401).json({ error: 'غير مصرح بعرض تفاصيل هذا الطلب' });
    }

    try {
      const { rows: [order] } = await dentrustDb.query(
        'SELECT * FROM public.orders WHERE id=$1 LIMIT 1',
        [orderId]
      );
      if (!order) {
        return res.status(404).json({ error: 'الطلب غير موجود' });
      }

      if (!authorizedByOrderToken && customerTokenPayload) {
        const { rows: [cust] } = await posDb.query(
          'SELECT phone FROM customers WHERE id=$1 LIMIT 1',
          [customerTokenPayload.cid]
        );
        const custPhone = normalizePhoneDigits(cust?.phone || '');
        const orderPhone = normalizePhoneDigits(order.phone || '');
        if (!custPhone || !orderPhone || custPhone.slice(-10) !== orderPhone.slice(-10)) {
          return res.status(403).json({ error: 'هذا الطلب لا يخص حسابك' });
        }
      }

      const { rows: items } = await dentrustDb.query(
        'SELECT product_id, product_name, quantity, unit_price, selected_option FROM public.order_items WHERE order_id=$1 ORDER BY id ASC',
        [orderId]
      );

      return res.json({
        id: order.id,
        customerName: order.customer_name || '',
        phone: order.phone || '',
        city: order.city || '',
        region: order.region || '',
        street: order.street || '',
        buildingNumber: order.building_number || '',
        landmark: order.landmark || '',
        items: items.map((it) => ({
          productId: Number(it.product_id),
          productName: it.product_name || '',
          quantity: Number(it.quantity || 1),
          unitPrice: Number(it.unit_price || 0),
          selectedOption: it.selected_option || undefined,
        })),
        totalPrice: Number(order.total_price || 0),
        shippingFee: Number(order.shipping_fee || 0),
        discountAmount: Number(order.discount_amount || 0),
        promoCode: order.promo_code || null,
        paymentMethod: order.payment_method || 'cod',
        instapayAmount: Number(order.instapay_amount || 0),
        status: order.status || 'pending',
        createdAt: order.created_at || new Date().toISOString(),
      });
    } catch (err) {
      console.error('[GET /api/website/orders/:id Error]:', err);
      return res.status(500).json({ error: 'تعذر تحميل تفاصيل الطلب' });
    }
  });

  // GET /api/website/my-orders — Authenticated customer's own website orders (replaces direct Supabase public.orders read)
  app.get(`${BASE}/api/website/my-orders`, webCors, requireCustomerAuth, async (req, res) => {
    try {
      const { rows: [cust] } = await posDb.query(
        'SELECT id, phone, extra_phones FROM customers WHERE id=$1 LIMIT 1',
        [req.authCustomerId]
      );
      if (!cust) return res.status(404).json({ error: 'الحساب غير موجود' });

      const phones = [cust.phone, ...(String(cust.extra_phones || '').split(','))]
        .map((p) => normalizePhoneDigits(p))
        .filter((p) => p.length >= 10)
        .map((p) => p.slice(-10));
      const uniqueSuffixes = Array.from(new Set(phones));
      if (uniqueSuffixes.length === 0) return res.json([]);

      const { rows: orders } = await dentrustDb.query(
        `SELECT * FROM public.orders
         WHERE RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = ANY($1::text[])
         ORDER BY created_at DESC
         LIMIT 25`,
        [uniqueSuffixes]
      );
      if (orders.length === 0) return res.json([]);

      const orderIds = orders.map((o) => Number(o.id)).filter(Boolean);
      const { rows: allItems } = await dentrustDb.query(
        `SELECT order_id, product_id, product_name, quantity, unit_price, selected_option
         FROM public.order_items
         WHERE order_id = ANY($1::int[])
         ORDER BY id ASC`,
        [orderIds]
      );
      const itemsByOrder = new Map();
      for (const it of allItems) {
        const oid = Number(it.order_id);
        if (!itemsByOrder.has(oid)) itemsByOrder.set(oid, []);
        itemsByOrder.get(oid).push({
          productId: Number(it.product_id),
          productName: it.product_name || '',
          quantity: Number(it.quantity || 1),
          unitPrice: Number(it.unit_price || 0),
          selectedOption: it.selected_option || undefined,
        });
      }

      return res.json(
        orders.map((o) => ({
          id: o.id,
          customerName: o.customer_name || '',
          phone: o.phone || '',
          city: o.city || '',
          region: o.region || '',
          street: o.street || '',
          items: itemsByOrder.get(Number(o.id)) || [],
          totalPrice: Number(o.total_price || 0),
          shippingFee: Number(o.shipping_fee || 0),
          paymentMethod: o.payment_method || 'cod',
          status: o.status || 'pending',
          createdAt: o.created_at || new Date().toISOString(),
        }))
      );
    } catch (err) {
      console.error('[GET /api/website/my-orders Error]:', err);
      return res.status(500).json({ error: 'تعذر تحميل طلباتك' });
    }
  });
}

module.exports = {
  registerWebsiteCheckoutRoutes,
  signOrderToken,
  verifyOrderToken,
  computeServerShippingFee,
  validatePromoOnServer,
  findVariantInCbv,
};
