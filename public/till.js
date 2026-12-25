'use strict';

(function () {
  const codeEl = document.getElementById('code');
  const lookupEl = document.getElementById('lookup');
  const cartBody = document.querySelector('#cart tbody');
  const totalsEl = document.getElementById('totals');
  const customerEl = document.getElementById('customer');
  const sourceEl = document.getElementById('source');
  const addressWrap = document.getElementById('addressWrap');
  const addressEl = document.getElementById('address');
  const paymentEl = document.getElementById('payment');
  const creditOption = document.getElementById('creditOption');
  const paidNowWrap = document.getElementById('paidNowWrap');
  const paidNowEl = document.getElementById('paidNow');
  const payMsg = document.getElementById('payMsg');
  const discountNote = document.getElementById('discountNote');

  const state = { cart: [], quote: null, pending: null };

  const money = (piasters) => (piasters / 100).toFixed(2);

  function roleCap() {
    return Number(window.TILL?.roleCapBp ?? 0);
  }

  function customerBp() {
    const option = customerEl.options[customerEl.selectedIndex];
    return Number(option?.dataset?.bp ?? 0);
  }

  function effectiveBp() {
    return Math.min(customerBp(), roleCap());
  }

  function noteDiscount() {
    const bp = customerBp();
    const cap = roleCap();
    if (!bp) { discountNote.textContent = ''; return; }
    discountNote.textContent = bp > cap
      ? `خصم العميل ${bp / 100}% ومحدود لدورك بـ ${cap / 100}%`
      : `خصم العميل ${bp / 100}%`;
  }

  function setLookup(html) { lookupEl.className = ''; lookupEl.innerHTML = html; }

  async function post(url, body) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({ ok: false, error: 'bad_response' }));
    if (!response.ok || data.ok === false) throw new Error(data.error || `http_${response.status}`);
    return data;
  }

  async function scan(code) {
    const value = String(code ?? '').trim();
    if (!value) return;
    try {
      const data = await post('/api/till/scan', { code: value });
      const rows = data.batches.map((b) => `<tr><td>${b.batch_no}</td><td class="num">${b.expiry_month}</td><td class="num">${b.qty_on_hand}</td><td class="num">${b.held_qty}</td><td class="num">${b.available_qty}</td><td class="num">${money(b.unit_cost_piasters)}</td></tr>`).join('');
      setLookup(`
        <div><strong>${data.item.name}</strong> — متاح للبيع ${data.available} · محجوز ${data.held} · إجمالي ${data.onHand} · سعر ${money(data.item.pricePiasters)}</div>
        <div class="scroll" style="margin-top:6px"><table><thead><tr><th>تشغيلة</th><th>انتهاء</th><th>على الرف</th><th>محجوز</th><th>متاح</th><th>تكلفة</th></tr></thead><tbody>${rows}</tbody></table></div>
        <div class="row" style="margin-top:8px">
          <label style="margin:0">الكمية <input id="qty" inputmode="numeric" value="1" style="width:90px;display:inline-block"></label>
          <button type="button" id="addBtn">أضف (Enter)</button>
          <button type="button" id="holdBtn" class="ghost">احجز (F6)</button>
          <span class="muted">البيع هياخد الأقرب انتهاءً الأول.</span>
        </div>`);
      const qtyEl = document.getElementById('qty');
      qtyEl.focus();
      qtyEl.select();
      qtyEl.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); addLine(data.item, Number(qtyEl.value) || 1); } });
      document.getElementById('addBtn').addEventListener('click', () => addLine(data.item, Number(qtyEl.value) || 1));
      document.getElementById('holdBtn').addEventListener('click', () => holdItem(data.item, Number(qtyEl.value) || 1));
      codeEl.value = '';
    } catch (error) {
      setLookup(`<span style="color:#a33">الصنف مش موجود بالباركود ${value}. اكتب الاسم أو أضف الصنف من شاشة الأصناف.</span>`);
      codeEl.select();
    }
  }

  async function holdItem(item, qty) {
    try {
      const result = await post('/api/till/hold', { itemId: item.id, qty, customerId: customerEl.value || null, hours: window.TILL?.holdHours ?? null });
      setLookup(`<span style="color:#1f4d2b">اتحجز ${result.qty} من ${item.name} لحد ${new Date(result.expiresAt).toLocaleString('ar-EG')}. مش هتتباع لحد تاني.</span>`);
      codeEl.focus();
    } catch (error) {
      setLookup(`<span style="color:#a33">مش قادر أحجز: ${error.message === 'insufficient_stock' ? 'الكمية أكبر من المتاح للبيع' : error.message}</span>`);
    }
  }

  function addLine(item, qty) {
    if (!(qty > 0)) return;
    const existing = state.cart.find((line) => line.itemId === item.id);
    if (existing) existing.qty += qty;
    else state.cart.push({ itemId: item.id, name: item.name, qty });
    setLookup('<span class="muted">تمت الإضافة. امسح الصنف التالي.</span>');
    codeEl.focus();
    refresh();
  }

  async function refresh() {
    if (state.cart.length === 0) {
      cartBody.innerHTML = '';
      totalsEl.innerHTML = '<span class="muted">السلة فاضية.</span>';
      state.quote = null;
      return;
    }
    try {
      const quote = await post('/api/till/quote', { lines: state.cart.map((l) => ({ itemId: l.itemId, qty: l.qty })), customerId: customerEl.value || null });
      state.quote = quote;
      cartBody.innerHTML = quote.lines.map((line, index) => `
        <tr><td class="num">${index + 1}</td><td>${line.name}</td><td class="num">${line.qty}</td>
        <td class="num">${money(line.unitPricePiasters)}</td><td class="num">${money(line.discountPiasters)}</td>
        <td class="num">${money(line.netPiasters)}</td><td class="num">${money(line.costPiasters)}</td>
        <td class="num">${money(line.marginPiasters)}</td></tr>`).join('');
      totalsEl.innerHTML = `
        <div class="row" style="margin:0">
          <span>الإجمالي <strong class="num">${money(quote.totals.subtotalPiasters)}</strong></span>
          <span>خصم <strong class="num">${money(quote.totals.discountPiasters)}</strong> (${(quote.totals.discountBp / 100)}%)</span>
          <span>المطلوب <strong class="num">${money(quote.totals.totalPiasters)}</strong></span>
          <span>هامش <strong class="num">${money(quote.totals.marginPiasters)}</strong></span>
        </div>`;
    } catch (error) {
      totalsEl.innerHTML = `<span style="color:#a33">${error.message === 'insufficient_stock' ? 'الكمية أكبر من المتاح في المخزن' : error.message}</span>`;
    }
  }

  async function pay() {
    if (state.cart.length === 0) return;
    payMsg.textContent = 'بيتم التسجيل...';
    try {
      const result = await post('/api/till/sale', {
        lines: state.cart.map((l) => ({ itemId: l.itemId, qty: l.qty })),
        customerId: customerEl.value || null,
        source: sourceEl.value,
        address: addressEl.value,
        paymentMethod: paymentEl.value,
        paidNowPiasters: paymentEl.value === 'credit' ? Math.round(Number(paidNowEl.value || 0) * 100) : undefined,
      });
      // One action after a sale: open the receipt and let the browser print it. The same
      // action prints to PDF with no printer attached, so the layout can be checked today.
      payMsg.innerHTML = `<span style="color:#1f4d2b">تم البيع رقم <a href="/sales/${result.saleId}">${result.saleId}</a> — المطلوب ${money(result.totals.totalPiasters)} · هامش ${money(result.totals.marginPiasters)}</span>
        <button type="button" id="printBtn" style="margin-inline-start:8px">طباعة الإيصال (F10)</button>`;
      state.lastSaleId = result.saleId;
      document.getElementById('printBtn').addEventListener('click', printReceipt);
      state.cart = [];
      addressEl.value = '';
      paidNowEl.value = '';
      refresh();
      codeEl.focus();
    } catch (error) {
      const messages = {
        delivery_address_required: 'الدليفري محتاج عنوان',
        credit_requires_customer: 'الحساب الآجل محتاج عميل',
        paid_now_invalid: 'المدفوع دلوقتي أكبر من الإجمالي',
      };
      payMsg.innerHTML = `<span style="color:#a33">${messages[error.message] ?? error.message}</span>`;
    }
  }

  function printReceipt() {
    if (!state.lastSaleId) return;
    window.open(`/sales/${state.lastSaleId}/receipt?print=1`, '_blank');
  }

  function clearCart() {
    state.cart = [];
    payMsg.textContent = '';
    setLookup('<span class="muted">جاهز. امسح أول صنف.</span>');
    refresh();
    codeEl.focus();
  }

  codeEl.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); scan(codeEl.value); } });
  // Credit needs a name to owe it. The option stays disabled until a customer is attached,
  // and the paid-now field stays hidden unless credit is the chosen method, so nothing new
  // enters the keyboard path of a plain cash sale.
  function syncCredit() {
    const hasCustomer = Boolean(customerEl.value);
    creditOption.disabled = !hasCustomer;
    if (!hasCustomer && paymentEl.value === 'credit') paymentEl.value = 'cash';
    const isCredit = paymentEl.value === 'credit';
    paidNowWrap.style.display = isCredit ? 'block' : 'none';
    if (!isCredit) paidNowEl.value = '';
  }

  customerEl.addEventListener('change', () => { syncCredit(); noteDiscount(); refresh(); });
  paymentEl.addEventListener('change', syncCredit);
  syncCredit();
  sourceEl.addEventListener('change', () => { addressWrap.style.display = sourceEl.value === 'delivery' ? 'block' : 'none'; if (sourceEl.value === 'delivery') addressEl.focus(); });
  document.getElementById('payBtn').addEventListener('click', pay);
  document.getElementById('clearBtn').addEventListener('click', clearCart);

  // Camera scanning is the temporary path until a hardware scanner arrives.
  // Same lookup either way; it degrades to typing when the browser has no detector or no camera.
  const camDialog = document.getElementById('camDialog');
  const camVideo = document.getElementById('camVideo');
  const camStatus = document.getElementById('camStatus');
  let stream = null;
  let timer = null;

  function stopCamera() {
    if (timer) clearInterval(timer);
    timer = null;
    if (stream) stream.getTracks().forEach((track) => track.stop());
    stream = null;
    camDialog.close();
  }

  async function openCamera() {
    if (!('BarcodeDetector' in window)) {
      camStatus.textContent = 'المتصفح ده مش بيدعم قراءة الباركود من الكاميرا. اكتب الكود أو امسحه بالاسكانر.';
      camDialog.showModal();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      camStatus.textContent = 'مفيش كاميرا متاحة. اكتب الكود.';
      camDialog.showModal();
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      camVideo.srcObject = stream;
      await camVideo.play();
      camStatus.textContent = 'وجّه الكاميرا على الباركود.';
      const detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'] });
      timer = setInterval(async () => {
        try {
          const codes = await detector.detect(camVideo);
          if (codes && codes.length > 0) {
            const value = codes[0].rawValue;
            stopCamera();
            await scan(value);
          }
        } catch (error) { /* keep trying while the frame is unclear */ }
      }, 350);
      camDialog.showModal();
    } catch (error) {
      camStatus.textContent = 'مفيش صلاحية كاميرا أو مفيش كاميرا. اكتب الكود أو استخدم الاسكانر.';
      camDialog.showModal();
    }
  }

  document.getElementById('camBtn').addEventListener('click', openCamera);
  document.getElementById('camClose').addEventListener('click', stopCamera);
  camDialog.addEventListener('close', () => { if (stream) stopCamera(); });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'F2') { event.preventDefault(); codeEl.focus(); codeEl.select(); }
    else if (event.key === 'F3') { event.preventDefault(); document.getElementById('qty')?.focus(); }
    else if (event.key === 'F4') { event.preventDefault(); customerEl.focus(); }
    else if (event.key === 'F10') { event.preventDefault(); printReceipt(); }
    else if (event.key === 'F5') { event.preventDefault(); sourceEl.focus(); }
    else if (event.key === 'F6') { event.preventDefault(); document.getElementById('holdBtn')?.click(); }
    else if (event.key === 'F7') { event.preventDefault(); openCamera(); }
    else if (event.key === 'F9') { event.preventDefault(); pay(); }
    else if (event.key === 'Escape') { event.preventDefault(); clearCart(); }
  });

  noteDiscount();
  refresh();
})();
