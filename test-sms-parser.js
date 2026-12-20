// Test bộ đọc SMS/thông báo ngân hàng — chạy: node test-sms-parser.js
global.window={};require(require('path').join(__dirname,'www/js/sms-bank-parser.js'));const P=window.QLT_SmsBankParser;let f=0;
const T=(addr,body,exp,msg)=>{const r=P.parseSms({address:addr,body,date:1});const got={};for(const k of Object.keys(exp))got[k]=r?r[k]:undefined;const ok=JSON.stringify(got)===JSON.stringify(exp);if(!ok)f++;console.log((ok?'PASS ':'FAIL ')+msg+(ok?'':'\n   got '+JSON.stringify(got)+'\n   exp '+JSON.stringify(exp)))};
T('Vietcombank','TK 1234 da tru 150.000đ luc 10:00. So du 2.000.000đ',{amount:150000,type:'expense',balance:2000000},'số tiền có "đ"');
T('Vietcombank','TK 1234 nhan 500,000 VND. Chi tiet xem app',{amount:500000,type:'income'},'"nhan" + "Chi tiet" → thu');
T('MBBank','TK 0123 GD: +2,000,000.00 VND 01/05/26 SD: 5,000,000.00 VND ND: luong',{amount:2000000,type:'income',balance:5000000,note:'luong'},'MB có phần lẻ .00');
T('Vietcombank','TK ...8842 -50,000VND luc 10:20 01/05/2026. SDC: 1,234,000 VND. Noi dung: AN TRUA',{amount:50000,type:'expense',balance:1234000,note:'AN TRUA'},'VCB: ghi chú không bắt "ND" trong "VND"');
T('Vietcombank','So du TK VCB 0611000170 +18,451,138 VND luc 08:00:01. So du 20,000,000 VND. Ref //SAL2026132S069035548002//DHNT CHI TIEN LUONG',{amount:18451138,type:'income',note:'DHNT CHI TIEN LUONG'},'VCB app: lương');
T('TCB','TK 19031234567 Phat sinh GD: -500,000 VND luc 12:00 01/05/2026. So du: 3,000,000 VND. ND: Thanh toan QR',{amount:500000,type:'expense',balance:3000000,note:'Thanh toan QR'},'TCB chi');
T('BIDV','BIDV: TK 12100001234567 GD: -300,000 VND. SD: 2,000,000 VND. ND: chuyen tien',{amount:300000,type:'expense',balance:2000000,note:'chuyen tien'},'BIDV chi');
T('ACB','ACB: TK ...1234 GD -200,000 VND. SDCK 1,500,000 VND. ND: an sang',{amount:200000,type:'expense',note:'an sang'},'ACB chi');
T('VPBank','TK 5678 nhan 1.000.000 VNĐ tu NGUYEN VAN A. SD 3.500.000 VNĐ',{amount:1000000,type:'income',balance:3500000},'VNĐ có dấu');
T('VPBank','TK 5678 thanh toan 120.000đ tai CIRCLE K. Thu phi 0d',{amount:120000,type:'expense'},'"Thu phi" không làm thành thu');
T('MBBank','TK 09xxx666|GD: -2,000,000VND 20/12/26 10:00|SD: 8,000,000VND|ND: Mo tien gui so tich luy',{amount:2000000,type:'expense',balance:8000000},'MB định dạng | ');
console.log(f?f+' FAIL':'ALL PASS'); if (f) process.exitCode = 1;
