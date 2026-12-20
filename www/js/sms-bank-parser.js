// ============================================================
// SMS Bank Parser — parse tin nhắn giao dịch ngân hàng VN
// ============================================================
// Hỗ trợ: Vietcombank (VCB), Techcombank (TCB), MBBank (MB),
//         ACB, BIDV, VPBank, Agribank, TPBank, Sacombank, VietinBank
//
// Mỗi NH có format SMS khác nhau, cần regex riêng. Format có thể đổi
// theo thời gian — nếu thấy parse fail, kiểm tra lại regex từ SMS thật.
// ============================================================

(function () {
  'use strict';

  // Detect bank từ sender address (VD: "Vietcombank", "TCB", "BIDV", "+84902xxx")
  // Hoặc từ package name của notif (vd "com.VCB" → 'vcb', "com.mbmobile" → 'mb')
  // Trả về bank key hoặc null nếu không phải bank SMS.
  function detectBank(address) {
    if (!address) return null;
    const a = String(address).toUpperCase();
    // Match từ tên/package — broad regex catch nhiều variant
    if (/VCB|VIETCOMBANK|DIGIBANK/.test(a)) return 'vcb';
    if (/TCB|TECHCOMBANK/.test(a)) return 'tcb';
    if (/MBBANK|MB.BANK|MOBILEBANKING|MBMOBILE|^MB(?!SB|FC)/.test(a)) return 'mb';
    if (/\bACB\b|ACBONE|ACB.BANK|ACB.MOBILE/.test(a)) return 'acb';
    if (/BIDV|SMARTBANKING/.test(a)) return 'bidv';
    if (/VPB|VPBANK|VPB.NEO/.test(a)) return 'vpb';
    if (/AGRIBANK|VBA|AGRIBANKPLUS/.test(a)) return 'agri';
    if (/TPB|TPBANK|TPBMB/.test(a)) return 'tpb';
    if (/SACOMBANK|STB/.test(a)) return 'sacom';
    if (/VIETINBANK|VTB|CTG|IPAY|EFAST/.test(a)) return 'vtb';
    if (/\bSHB\b/.test(a)) return 'shb';
    if (/HDBANK|HDB/.test(a)) return 'hdb';
    if (/\bVIB\b/.test(a)) return 'vib';
    if (/\bMSB\b/.test(a)) return 'msb';
    if (/\bOCB\b/.test(a)) return 'ocb';
    if (/EXIMBANK|EIB/.test(a)) return 'eib';
    if (/SEABANK|SSB/.test(a)) return 'seab';
    if (/PVCOMBANK/.test(a)) return 'pvcom';
    if (/NCB|NCBBANK/.test(a)) return 'ncb';
    if (/\bABBANK\b|ABB/.test(a)) return 'abb';
    if (/SCB(?!I)/.test(a)) return 'scb';
    if (/LIENVIETPOSTBANK|LPB/.test(a)) return 'lpb';
    if (/BACABANK|BAB/.test(a)) return 'bab';
    if (/VIETCAPITAL|BVB/.test(a)) return 'bvb';
    // Heuristic cuối: nếu address hoặc body có hint là bank → 'unknown'
    if (/BANK|NGAN HANG|NGÂN HÀNG/.test(a)) return 'unknown';
    return null;
  }

  // Đơn vị tiền sau số: VND / VNĐ / đ / d. Không dùng \b vì "đ"/"Đ" không phải ký tự
  // "word" trong regex JS → "150.000đ " trước đây không khớp.
  const CUR = '(?:VND|VNĐ|VNđ|đ|Đ|d)(?![A-Za-z0-9À-ỹ])';
  const AMT_CUR = new RegExp('([+-]?[\\d][\\d,.]*)\\s*' + CUR, 'i');

  // Parse số tiền VND từ string. VD: "50,000VND" / "50.000 VND" / "1,234,567đ" / "2,000,000.00"
  function parseAmount(str) {
    if (!str) return null;
    let s = String(str).trim().replace(/[.,]+$/, '');
    // Phần lẻ ".00" / ",00" ở cuối (sau nhóm hàng nghìn) → bỏ, trước đây bị nhân 100 lần
    s = s.replace(/^([+-]?\d{1,3}(?:[.,]\d{3})*)[.,]\d{1,2}$/, '$1');
    const cleaned = s.replace(/[^\d]/g, '');
    const n = parseInt(cleaned, 10);
    return isNaN(n) ? null : n;
  }

  // Bỏ dấu tiếng Việt + đ→d, chữ thường — để so từ khoá
  function plain(str) {
    return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
  }

  // Ghi chú sau "ND:" / "Noi dung:" / "Mo ta:"… — "ND" phải đứng riêng (không phải đuôi của "VND")
  const NOTE_RE = /(?:^|[^A-Za-z])(?:(?:Noi dung|Nội dung|Mo ta|Mô tả|Description|Memo)\s*[:\s]|ND\s*:)\s*([^\n|]+?)(?=\.\s|\.$|\||\n|$)/i;
  function extractNote(body) {
    const m = String(body || '').match(NOTE_RE);
    return m ? m[1].trim() || null : null;
  }

  // Detect type: 'expense' (trừ tiền) | 'income' (cộng tiền)
  // Heuristic: dấu - hoặc chữ "trừ", "GD: -" → expense
  //            dấu + hoặc "cộng", "GD: +", "nhận" → income
  function detectType(body, amountStr) {
    // Có dấu - / + rõ ràng trước số tiền
    if (amountStr && /^-/.test(amountStr.trim())) return 'expense';
    if (amountStr && /^\+/.test(amountStr.trim())) return 'income';
    // Từ khoá (đã bỏ dấu), khớp nguyên từ. Trước đây "chi" khớp cả "Chi tiet", "chi nhanh";
    // "pay" khớp "ipay"; "thu" khớp "thu phi" → tin nhận tiền bị tính thành chi.
    const b = plain(body);
    const EXP = /(?:\b(?:tru|rut(?: tien)?|chuyen ra|chuyen di|thanh toan|mua hang|ghi no|debit|chi tieu|tt hoa don)\b|gd:\s*-)/;
    const INC = /(?:\b(?:cong|nhan(?: tien)?|chuyen vao|tien vao|hoan tien|ghi co|credit|tra lai|tien lai)\b|gd:\s*\+)/;
    const e = b.search(EXP), i = b.search(INC);
    if (e >= 0 && i >= 0) return i < e ? 'income' : 'expense'; // từ khoá xuất hiện trước thắng
    if (i >= 0) return 'income';
    if (e >= 0) return 'expense';
    // Default expense (đa số SMS NH là chi)
    return 'expense';
  }

  // ===== Shared helper: extract balance — lenient cho mọi biến thể NH dùng =====
  // Coverage: SDC/SDCK (VCB), SD (BIDV), "So du" (MB/TCB), "Số dư" có dấu,
  //   "Số dư mới/còn lại/khả dụng/hiện tại", "Balance", "Number".
  // Currency: VND, VNĐ, đ, d (lazy). Separator: dấu phẩy hoặc dấu chấm.
  // Bug cũ: mỗi parser viết regex riêng, miss case có dấu / dùng "đ" / cụm dài.
  function extractBalance(body) {
    if (!body) return null;
    // Normalize: bỏ dấu tiếng Việt (NFD + strip combining marks) → match dễ hơn
    const bN = body.normalize('NFD').replace(/[̀-ͯ]/g, '');
    const patterns = [
      // "So du mới / con lai / kha dung / hien tai / cuoi" + variants
      /(?:so du(?:\s+(?:moi|con lai|kha dung|hien tai|cuoi|sau gd|sau cùng))?)\s*[:=]?\s*([\d,.]+)\s*(?:VND|VNĐ|VNđ|đ|Đ|d)(?![A-Za-z0-9À-ỹ])/i,
      // SDC, SDCK (Vietcombank)
      /\bSDC[K]?\s*[:=]?\s*([\d,.]+)\s*(?:VND|VNĐ|VNđ|đ|Đ|d)(?![A-Za-z0-9À-ỹ])/i,
      // SD (BIDV), nhưng tránh bắt "TK 12345 SD..." khi SD đứng cạnh số TK
      /(?:^|[^A-Z])SD\s*[:=]?\s*([\d,.]+)\s*(?:VND|VNĐ|VNđ|đ|Đ|d)(?![A-Za-z0-9À-ỹ])/i,
      // Balance (English fallback)
      /\bBalance\s*[:=]?\s*([\d,.]+)\s*(?:VND|VNĐ|VNđ|đ|Đ|d)(?![A-Za-z0-9À-ỹ])/i,
      // "Available", "Avail balance"
      /\bAvail(?:able)?(?:\s+balance)?\s*[:=]?\s*([\d,.]+)\s*(?:VND|VNĐ|VNđ|đ|Đ|d)(?![A-Za-z0-9À-ỹ])/i
    ];
    for (const p of patterns) {
      const m = bN.match(p);
      if (m) {
        const n = parseAmount(m[1]);
        // Sanity: balance phải > 0 và có vẻ hợp lý (> 100đ — tránh nhầm số TK)
        if (n != null && n >= 100) return n;
      }
    }
    return null;
  }

  // ===== Parsers cho từng bank =====
  // Mỗi function nhận body string, return { amount, type, accountSuffix, balance, note, raw } | null

  // Vietcombank: nhiều format khác nhau theo nguồn (SMS truyền thống, Banking app notif):
  //   1. SMS cũ: "TK ...8842 -50,000VND lúc HH:mm DD/MM/YYYY. SDC: 1,234,000 VND. Noi dung: ..."
  //   2. SMS chuyển khoản: "VCB: GD chuyen khoan ... Noi dung: ..."
  //   3. App notif: "Số dư TK VCB 0611...170 +18,451,138 VND lúc HH:MM:SS. Số dư N VND. Ref //SAL_CODE//<DESCRIPTION>"
  function parseVCB(body) {
    const amtMatch = body.match(AMT_CUR);
    if (!amtMatch) return null;
    const amount = parseAmount(amtMatch[1]);
    if (!amount) return null;
    const type = detectType(body, amtMatch[1]);
    const accMatch = body.match(/TK\s*\.{0,3}(\d{3,5})/i);
    const accountSuffix = accMatch ? accMatch[1] : null;
    const balance = extractBalance(body);

    // Note extraction — thử nhiều format theo thứ tự ưu tiên:
    let note = null;
    let m;
    // (1) Format SMS cũ: "Noi dung: ABC" / "ND: ABC" / "Mo ta: ABC"
    note = extractNote(body);
    // (2) Format App notif: "Ref //SAL2026132S069035548002//DHNT CHI TIEN LUONG..."
    //     Description sau dấu // thứ 2, kéo đến cuối line / cuối string.
    if (!note) {
      m = body.match(/Ref\s*\/\/[A-Z0-9]+\/\/(.+?)(?:\s*$|\n)/i);
      if (m) note = m[1].trim();
    }
    // (3) Format chuyển khoản đến/đi: "...|ND: NGUYEN VAN A chuyen tien" hoặc
    //     "DEN: NGUYEN VAN A - <acc>|ND: <description>". Pipe-separated.
    if (!note) {
      m = body.match(/\|\s*ND\s*[:\s]+([^|\n]+)/i);
      if (m) note = m[1].trim();
    }
    // (4) Generic fallback: bất kỳ "//CODE//<text>" pattern (cho format không chuẩn)
    if (!note) {
      m = body.match(/\/\/[A-Z0-9]{5,}\/\/(.+?)(?:\s*$|\n|\|)/);
      if (m) note = m[1].trim();
    }

    return { amount, type, accountSuffix, balance, note, bank: 'vcb' };
  }

  // Techcombank: "TK 1903xxxxxxx Phat sinh GD: -500,000 VND luc HH:mm DD/MM/YYYY..."
  function parseTCB(body) {
    const amtMatch = body.match(AMT_CUR);
    if (!amtMatch) return null;
    const amount = parseAmount(amtMatch[1]);
    if (!amount) return null;
    const type = detectType(body, amtMatch[1]);
    const accMatch = body.match(/TK\s*(\d{4,})/i);
    const accountSuffix = accMatch ? accMatch[1].slice(-4) : null;
    const balance = extractBalance(body);
    const note = extractNote(body);
    return { amount, type, accountSuffix, balance, note, bank: 'tcb' };
  }

  // MBBank: nhiều format:
  //   1. SMS cũ: "TK xxxxxxxx GD: +500,000 VND ... So du: 1,234,567 VND. ND: ..."
  //   2. Notif biến động số dư: "TK 09xxx666|GD: -2,000,000VND ... ND: Mo tien gui so tich luy ..."
  //   3. Notif mở sổ tiết kiệm (CONFIRMATION — không phải tx mới):
  //      "Tài khoản tiền gửi: 0323844555813. Số tiền: 2,000,000.00 VND. Kỳ hạn: 6 tháng. Lãi suất: 4.75%/năm"
  function parseMB(body) {
    // (3) Detect "Mở tiền gửi số tích lũy" confirmation → đây CHỈ là xác nhận, KHÔNG tạo tx
    // (vì tx debit/credit đã có ở 2 notif trước). Return null để skip.
    if (/T[àa]i kho[aả]n ti[eề]n g[uưử]i/i.test(body)
        && /K[yỳ] h[aạ]n/i.test(body)
        && /L[aã]i su[aấ]t/i.test(body)) {
      return null;
    }

    const amtMatch = body.match(new RegExp('(?:GD|PS)[:\\s]+([+-]?[\\d][\\d,.]*)\\s*' + CUR, 'i'))
                  || body.match(new RegExp('([+-][\\d][\\d,.]*)\\s*' + CUR, 'i'))
                  || body.match(AMT_CUR);
    if (!amtMatch) return null;
    const amount = parseAmount(amtMatch[1]);
    if (!amount) return null;
    const type = detectType(body, amtMatch[1]);
    const accMatch = body.match(/TK\s*[*x]*(\d{3,5})/i);
    const accountSuffix = accMatch ? accMatch[1] : null;
    const balance = extractBalance(body);
    const note = extractNote(body);

    // Detect savings keyword trong note/body → mark flag
    const isSavings = /so\s+tich\s+luy|tien\s+gui|tiet\s+kiem|TK\s+TIEN\s+GUI/i.test(body);

    return {
      amount, type, accountSuffix, balance, note, bank: 'mb',
      _savings: isSavings  // app sẽ skip tạo tx income nếu _savings + income
    };
  }

  // ACB: "ACB: TK ...1234 GD -200,000 VND. SDCK 1,500,000 VND. ND: ..."
  function parseACB(body) {
    const amtMatch = body.match(AMT_CUR);
    if (!amtMatch) return null;
    const amount = parseAmount(amtMatch[1]);
    if (!amount) return null;
    const type = detectType(body, amtMatch[1]);
    const accMatch = body.match(/TK\s*\.{0,3}(\d{3,5})/i);
    const accountSuffix = accMatch ? accMatch[1] : null;
    const balance = extractBalance(body);
    const note = extractNote(body);
    return { amount, type, accountSuffix, balance, note, bank: 'acb' };
  }

  // BIDV: "BIDV: TK 12100001234567 GD: -300,000 VND. SD: 2,000,000 VND. ND: ..."
  function parseBIDV(body) {
    const amtMatch = body.match(AMT_CUR);
    if (!amtMatch) return null;
    const amount = parseAmount(amtMatch[1]);
    if (!amount) return null;
    const type = detectType(body, amtMatch[1]);
    const accMatch = body.match(/TK\s*(\d{4,})/i);
    const accountSuffix = accMatch ? accMatch[1].slice(-4) : null;
    const balance = extractBalance(body);
    const note = extractNote(body);
    return { amount, type, accountSuffix, balance, note, bank: 'bidv' };
  }

  // Generic fallback parser — dùng cho bank chưa có regex riêng (VPB, Agri, TPB...)
  // Best-effort: tìm số tiền VND đầu tiên + heuristic detect type
  function parseGeneric(body, bank) {
    const amtMatch = body.match(AMT_CUR);
    if (!amtMatch) return null;
    const amount = parseAmount(amtMatch[1]);
    if (!amount || amount < 1000) return null; // bỏ noise (vd: "1 đ phí")
    const type = detectType(body, amtMatch[1]);
    const accMatch = body.match(/TK\s*[*x]*(\d{3,5})/i);
    const accountSuffix = accMatch ? accMatch[1] : null;
    const balance = extractBalance(body);
    const note = extractNote(body);
    return { amount, type, accountSuffix, balance, note, bank };
  }

  // Main entry: parse 1 SMS message
  // input: { address, body, date }
  // output: { amount, type, accountSuffix, balance, note, bank, address, body, date, smsId } | null
  function parseSms(sms) {
    if (!sms?.body) return null;
    // Ưu tiên bankHint (vd: từ pkg name của notif — chắc chắn 100%).
    // Fallback: detectBank regex từ address text (cho SMS sender, hoặc pkg unknown).
    const bank = sms.bankHint || detectBank(sms.address);
    if (!bank) return null;

    let parsed;
    try {
      switch (bank) {
        case 'vcb':  parsed = parseVCB(sms.body); break;
        case 'tcb':  parsed = parseTCB(sms.body); break;
        case 'mb':   parsed = parseMB(sms.body); break;
        case 'acb':  parsed = parseACB(sms.body); break;
        case 'bidv': parsed = parseBIDV(sms.body); break;
        default:     parsed = parseGeneric(sms.body, bank);
      }
    } catch (e) {
      console.warn('[SmsParser] Parse error', bank, e);
      return null;
    }
    if (!parsed) return null;

    return {
      ...parsed,
      address: sms.address,
      body: sms.body,
      date: sms.date,
      smsId: sms.id,
      // Hash để anti-duplicate (body + date là unique enough)
      hash: _hashStr(`${sms.address}|${sms.date}|${parsed.amount}`)
    };
  }

  // Simple hash (FNV-like) — đủ chống dup, không cần crypto
  function _hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return Math.abs(h).toString(36);
  }

  // Tên hiển thị bank
  const BANK_NAMES = {
    vcb: 'Vietcombank', tcb: 'Techcombank', mb: 'MBBank', acb: 'ACB',
    bidv: 'BIDV', vpb: 'VPBank', agri: 'Agribank', tpb: 'TPBank',
    sacom: 'Sacombank', vtb: 'VietinBank', shb: 'SHB', hdb: 'HDBank',
    vib: 'VIB', msb: 'MSB', ocb: 'OCB',
    eib: 'Eximbank', seab: 'SeABank', pvcom: 'PVcomBank',
    ncb: 'NCB', abb: 'ABBank', scb: 'SCB', lpb: 'LienVietPostBank',
    bab: 'BacABank', bvb: 'BanVietBank',
    unknown: 'Ngân hàng (chưa rõ)'
  };

  // Alias để match ví của user — đã normalize (lowercase + bỏ dấu + bỏ space/dấu chấm).
  // Mỗi bank chứa nhiều biến thể: mã, tên đầy đủ, tên Việt thường gọi.
  // Khi match: cũng normalize tên ví theo cùng cách rồi check includes.
  const BANK_ALIASES = {
    vcb:   ['vcb', 'vietcombank', 'vietcom', 'ngoaithuong', 'nhntvn'],
    tcb:   ['tcb', 'techcombank', 'techcom'],
    mb:    ['mb', 'mbbank', 'mbb', 'militarybank', 'quandoi'],
    acb:   ['acb', 'asiacommercial', 'achau'],
    bidv:  ['bidv', 'dautuvaphattrien', 'dtpt'],
    vpb:   ['vpb', 'vpbank', 'vietnamprosperity', 'vnthinhvuong'],
    agri:  ['agri', 'agribank', 'nongnghiep'],
    tpb:   ['tpb', 'tpbank', 'tienphong'],
    sacom: ['sacom', 'sacombank', 'saigonthuongtin', 'stb'],
    vtb:   ['vtb', 'vietinbank', 'congthuong', 'vietin'],
    shb:   ['shb', 'saigonhanoi'],
    hdb:   ['hdb', 'hdbank', 'phattrientphcm', 'hcmcdev'],
    vib:   ['vib', 'internationalbank', 'quocte'],
    msb:   ['msb', 'maritimebank', 'hanghai'],
    ocb:   ['ocb', 'orientcommercial', 'phuongdong'],
    eib:   ['eib', 'eximbank', 'xuatnhapkhau'],
    seab:  ['seab', 'seabank', 'dongnama'],
    pvcom: ['pvcom', 'pvcombank', 'daukhi'],
    ncb:   ['ncb', 'quocdan', 'navibank'],
    abb:   ['abb', 'abbank', 'anbinh'],
    scb:   ['scb', 'saigoncommercial', 'saigonbank'],
    lpb:   ['lpb', 'lienvietpostbank', 'lienviet'],
    bab:   ['bab', 'bacabank', 'baca'],
    bvb:   ['bvb', 'banvietbank', 'banviet', 'vietcapital']
  };

  // Map TRỰC TIẾP package name của app NH → bank code.
  // Nguồn chân lý cho notif: nếu pkg ở đây → bank code chắc chắn 100%, không phụ thuộc regex text.
  // Để thêm bank mới: chỉ cần thêm pkg vào đây + BANK_PACKAGES whitelist trong NotificationReaderService.
  const PKG_TO_BANK = {
    'com.VCB': 'vcb',
    'com.vcb.digibank': 'vcb',
    'vn.com.vcb.digibank': 'vcb',
    'com.mbmobile': 'mb',
    'com.mbbank.app': 'mb',
    'com.techcombank.bb.app': 'tcb',
    'vn.com.techcombank.app': 'tcb',
    'mobile.acb.com.vn': 'acb',
    'com.acb.bank': 'acb',
    'com.vnpay.bidv': 'bidv',
    'com.bidv.smartbanking': 'bidv',
    'com.vpbank.mobiletest': 'vpb',
    'com.vpb.mobilebanking': 'vpb',
    'com.vpbank.neo': 'vpb',
    'vn.com.tpbank.tpbmb': 'tpb',
    'com.tpb.app': 'tpb',
    'com.sacombank.ewallet': 'sacom',
    'com.sacombank.spbb': 'sacom',
    'com.vietinbank.ipay': 'vtb',
    'vn.com.vietinbank.efast': 'vtb',
    'com.vnpay.agribankplus': 'agri',
    'vn.agribank.emobilebanking': 'agri',
    'com.shb.mb': 'shb',
    'com.hdbank.fintech': 'hdb',
    'com.vib.app': 'vib',
    'com.msb.smartmb': 'msb',
    'com.ocbnews.cbs': 'ocb'
  };

  window.QLT_SmsBankParser = {
    detectBank,
    parseSms,
    BANK_NAMES,
    BANK_ALIASES,
    PKG_TO_BANK,
    bankName: (key) => BANK_NAMES[key] || key,
    // Lookup bank code từ pkg name. Trả null nếu pkg không known (caller fallback regex detect).
    bankFromPackage: (pkg) => PKG_TO_BANK[pkg] || null
  };
})();
