// perf/k6/scenarios/purchase-journey.js
//
// Scenario C — luồng MUA HÀNG, chạy song song với luồng duyệt.
// Việc 2.8 - 2.11 trong ../PLAN.md.
//
// Khác hai scenario trước (mỗi file 1 luồng duy nhất), file này chạy ĐỒNG THỜI
// 2 loại người dùng bằng `options.scenarios`:
//
//   ~70% VU  →  chỉ duyệt (đọc)        — `browse`
//   ~30% VU  →  đi hết luồng mua hàng  — `buy`
//
// Vì sao phải trộn tỉ lệ thay vì test riêng từng luồng: một bài test toàn đọc
// cho số liệu quá lạc quan. Đọc có thể cache, chạy song song vô hại; còn GHI
// (thêm giỏ hàng, tạo đơn) phải khoá row trong DB và không cache được. Traffic
// thật luôn là hỗn hợp, nên tải hỗn hợp mới bộc lộ được loại nghẽn mà bài test
// thuần đọc không bao giờ thấy (xem ../LEARNING.md Case 1).
//
// Chạy:
//   k6 run perf/k6/scenarios/purchase-journey.js                 # baseline (mặc định)
//   k6 run -e TIER=smoke perf/k6/scenarios/purchase-journey.js   # kiểm tra script chạy đúng
//   k6 run -e TIER=load perf/k6/scenarios/purchase-journey.js    # 25 VU — mốc báo cáo
//
// LƯU Ý VỀ DỮ LIỆU: setup() đăng ký 1 user test cho mỗi VU, kèm 1 địa chỉ và 1
// thẻ. Mỗi iteration của luồng mua tạo thêm 1 đơn hàng. Chạy mốc stress để lại
// khá nhiều rác trong DB — reset bằng `npm run app:reset`.

import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Trend } from 'k6/metrics';
import {
  BASE_URL,
  ENDPOINTS,
  VUS,
  THINK_TIME,
  MIN_CARD_EXP_YEAR,
  STANDARD_DELIVERY_ID,
  SECURITY_QUESTION_ID,
  jsonParams,
  loadStages,
} from '../lib/config.js';

// ---------------------------------------------------------------------------
// 1. Custom metric
// ---------------------------------------------------------------------------
// Tách riêng 2 bước GHI của luồng mua, vì đây là phần khác biệt về bản chất so
// với mọi thứ đã đo ở Scenario A/B:
//   - addToBasket: INSERT 1 row, có kiểm tra giỏ hàng thuộc đúng user
//   - checkout:    đọc giỏ → tính tiền → tạo đơn → xoá giỏ (nhiều việc nhất)
const addToBasketDuration = new Trend('step_add_to_basket_ms', true);
const checkoutDuration = new Trend('step_checkout_ms', true);

// ---------------------------------------------------------------------------
// 2. Mức tải + chia tỉ lệ 70/30 (việc 2.9)
// ---------------------------------------------------------------------------
const TIER = __ENV.TIER || 'baseline';
const TARGET_VUS = VUS[TIER];

if (!TARGET_VUS) {
  throw new Error(`TIER không hợp lệ: "${TIER}". Chọn một trong: ${Object.keys(VUS).join(', ')}`);
}

const isSmoke = TIER === 'smoke';

// Chia VU theo tỉ lệ hành vi. `Math.max(1, ...)` để mốc smoke (2 VU) vẫn có ít
// nhất 1 VU mua — nếu không, bài smoke sẽ "pass" mà chưa từng chạy thử phần
// code quan trọng nhất của file này.
const BUY_VUS = Math.max(1, Math.round(TARGET_VUS * 0.3));
const BROWSE_VUS = Math.max(1, TARGET_VUS - BUY_VUS);
// Tổng VU thực tế k6 sẽ cấp — dùng để biết setup() cần tạo bao nhiêu user.
const TOTAL_VUS = BUY_VUS + BROWSE_VUS;

const LATENCY_P95_MS = TIER === 'stress' ? 3000 : 500;
const MAX_FAIL_RATE = TIER === 'stress' ? 0.2 : 0.01;

// Hình dáng tải dùng chung cho cả 2 scenario, để chúng tăng/giảm cùng nhau —
// nếu lệch pha, số liệu sẽ trộn hai mức tải khác nhau và không giải thích được.
function stages(target) {
  return loadStages(target, isSmoke);
}

export const options = {
  // ---- Hai luồng song song (việc 2.9) ----
  // Mỗi scenario có executor, số VU và hàm entry riêng. Cùng chạy từ giây 0
  // (`startTime` mặc định), nên k6 trộn traffic của cả hai — đúng như thật.
  //
  // `exec` trỏ tới tên hàm export trong file này. Vì có `scenarios`, k6 KHÔNG
  // gọi `export default function()` nữa — bỏ `exec` là scenario không chạy gì.
  scenarios: {
    browse: {
      executor: 'ramping-vus',
      exec: 'browseFlow',
      stages: stages(BROWSE_VUS),
      // `tags` ở cấp scenario tự gắn vào MỌI metric do scenario đó sinh ra —
      // nhờ vậy mới lọc được "p95 của riêng luồng mua" ở phần thresholds.
      tags: { flow: 'browse' },
    },
    buy: {
      executor: 'ramping-vus',
      exec: 'buyFlow',
      stages: stages(BUY_VUS),
      tags: { flow: 'buy' },
    },
  },

  // setup() phải đăng ký user + tạo địa chỉ + thẻ cho từng VU (xem mục 3).
  // Mốc stress 100 VU = 300 request tuần tự, vượt hẳn mặc định 60s của k6.
  setupTimeout: '180s',

  thresholds: {
    http_req_failed: [`rate<${MAX_FAIL_RATE}`],

    // Ngưỡng theo từng loại request. Checkout được nới gấp đôi vì nó là bước
    // nặng nhất trong cả bộ test: đọc giỏ hàng, tính tiền, tạo đơn, rồi xoá
    // giỏ — nhiều lần ghi trong một request.
    'http_req_duration{name:Catalog}': [`p(95)<${LATENCY_P95_MS}`],
    'http_req_duration{name:AddToBasket}': [`p(95)<${LATENCY_P95_MS}`],
    'http_req_duration{name:Checkout}': [`p(95)<${LATENCY_P95_MS * 2}`],

    // Ngưỡng theo LUỒNG, không theo request: trả lời được câu "người đang mua
    // hàng có bị luồng duyệt làm chậm không?". Đây là thứ chỉ bài test tải hỗn
    // hợp mới đo được.
    'http_req_duration{flow:buy}': [`p(95)<${LATENCY_P95_MS * 2}`],

    // Tính đúng đắn vẫn tuyệt đối ở mọi mốc tải: app quá tải được phép chậm,
    // không được phép tạo đơn sai hoặc thêm hàng vào giỏ người khác.
    checks: ['rate==1.0'],
  },

  tags: { scenario: 'purchase-journey', tier: TIER },
};

// ---------------------------------------------------------------------------
// 3. setup() — chuẩn bị dữ liệu MỘT LẦN trước khi đo (việc 2.10)
// ---------------------------------------------------------------------------
// setup() chạy đúng 1 lần, TRƯỚC khi k6 bắt đầu tính tải, và giá trị nó trả về
// được truyền vào mọi VU. Request trong setup() vẫn bị tính vào metric, nhưng
// xảy ra ngoài giai đoạn giữ tải nên không làm nhiễu p95 của luồng đang đo.
//
// Vì sao không để mỗi VU tự login mỗi iteration: khi đó mỗi vòng lặp có thêm 1
// request login, và p95 của "luồng mua hàng" sẽ bị trộn chi phí đăng nhập —
// trong khi người mua thật đăng nhập 1 lần rồi mua nhiều lần.
//
// Vì sao KHÔNG dùng 1 tài khoản dùng chung (TEST_ACCOUNT trong lib/config.js):
// mọi VU sẽ share đúng 1 basket id. Chúng sẽ thêm hàng vào cùng 1 giỏ và
// checkout của VU này xoá sạch giỏ mà VU khác vừa thêm — số liệu vô nghĩa và
// các check sẽ đỏ ngẫu nhiên. Luồng CHỈ ĐỌC thì dùng chung được; luồng GHI thì
// không. Mỗi VU phải có user riêng.
//
// ponytail: tạo user cho CẢ TOTAL_VUS, kể cả các VU chỉ duyệt (không cần
// token). Lý do: k6 không cho biết trước VU id nào thuộc scenario nào, nên cấp
// đủ cho mọi id là cách chắc chắn không có 2 VU trùng user.
// Chi phí: ~70% user tạo ra không dùng tới (chỉ tốn thời gian setup, không ảnh
// hưởng số liệu). Nâng cấp khi: setup chậm tới mức khó chịu → cho mỗi buy VU
// tự đăng ký ở iteration đầu rồi cache lại trong biến module-scope.
const RUN_ID = __ENV.RUN_ID || `${Date.now()}`;
const PASSWORD = 'k6LoadTest123';

export function setup() {
  // ---- 3a. Lấy danh sách product id thật ----
  // Không hardcode id: Juice Shop seed lại DB mỗi lần container khởi động, và
  // dãy id có lỗ (probe thấy nhảy 9 → 13 → 29 → 32...). Hardcode sẽ cho 404
  // hoặc tệ hơn: thêm vào giỏ một sản phẩm không tồn tại.
  const res = http.get(`${BASE_URL}${ENDPOINTS.products}`, jsonParams(undefined, 'Catalog'));
  const products = res.json('data');

  if (!Array.isArray(products) || products.length === 0) {
    // Throw trong setup() làm cả lần chạy dừng ngay — đúng mong muốn: không có
    // sản phẩm thì không có gì để mua, mọi số liệu sau đó đều vô nghĩa.
    throw new Error(`setup: không lấy được danh sách sản phẩm (status ${res.status})`);
  }

  // Danh sách để DUYỆT: mọi sản phẩm đều mở xem được, kể cả hàng đã hết.
  const productIds = products.map((p) => p.id);

  // ---- 3a'. Danh sách để MUA: phải lọc theo tồn kho ----
  // Bẫy đã gặp thật (xem GHI CHÚ cuối file): tồn kho KHÔNG nằm trong payload
  // của /api/Products, phải gọi /api/Quantitys. Lấy id từ danh sách sản phẩm
  // rồi thêm vào giỏ thì khoảng 1/4 số sản phẩm trả 400 "out of stock" — bài
  // test đỏ vì dữ liệu seed, không phải vì hiệu năng.
  const qtyRes = http.get(`${BASE_URL}${ENDPOINTS.quantities}`, jsonParams(undefined, 'Catalog'));
  const quantities = qtyRes.json('data');

  if (!Array.isArray(quantities)) {
    throw new Error(`setup: không lấy được tồn kho (status ${qtyRes.status})`);
  }

  // Hai tiêu chí lọc, cả hai đều cần:
  //
  //   quantity >= MIN_STOCK — checkout TRỪ tồn kho thật (probe: mua 3 lần thì
  //     quantity 3 → 0). Lấy ngưỡng cao để pool không cạn giữa lần chạy và
  //     biến bài test hiệu năng thành bài test "hết hàng".
  //
  //   limitPerUser == null — sản phẩm có giới hạn mỗi người (VD limitPerUser 1)
  //     sẽ chặn chính VU đó ở iteration sau. Đó là luật nghiệp vụ đúng, nhưng
  //     không phải thứ ta đang đo.
  const MIN_STOCK = 50;
  const buyableIds = quantities
    .filter((q) => q.quantity >= MIN_STOCK && q.limitPerUser === null)
    .map((q) => q.ProductId);

  if (buyableIds.length === 0) {
    throw new Error(
      `setup: không còn sản phẩm nào đủ tồn kho (>= ${MIN_STOCK}) để mua. ` +
        `DB đã bị các lần chạy trước làm cạn hàng — chạy \`npm run app:reset\` rồi thử lại.`
    );
  }

  // ---- 3b. Mỗi VU 1 user, kèm địa chỉ + thẻ ----
  const users = [];

  for (let i = 1; i <= TOTAL_VUS; i++) {
    const email = `k6-buy-${RUN_ID}-v${i}@e2e.local`;

    const reg = http.post(
      `${BASE_URL}${ENDPOINTS.users}`,
      JSON.stringify({
        email,
        password: PASSWORD,
        passwordRepeat: PASSWORD,
        securityQuestion: { id: SECURITY_QUESTION_ID },
        securityAnswer: 'k6',
      }),
      jsonParams(undefined, 'Register')
    );

    if (reg.status !== 201) {
      throw new Error(`setup: đăng ký ${email} thất bại (status ${reg.status}): ${reg.body}`);
    }

    const loginRes = http.post(
      `${BASE_URL}${ENDPOINTS.login}`,
      JSON.stringify({ email, password: PASSWORD }),
      jsonParams(undefined, 'Login')
    );

    if (loginRes.status !== 200) {
      throw new Error(`setup: đăng nhập ${email} thất bại (status ${loginRes.status})`);
    }

    const auth = loginRes.json('authentication');
    const params = jsonParams(auth.token);

    // Địa chỉ + thẻ tạo sẵn ở đây, không tạo trong iteration: người mua thật
    // lưu địa chỉ/thẻ một lần rồi tái sử dụng. Tạo lại mỗi vòng lặp sẽ thổi
    // phồng số request ghi và làm checkout trông đắt hơn thực tế.
    const addr = http.post(
      `${BASE_URL}${ENDPOINTS.addresses}`,
      JSON.stringify({
        fullName: 'K6 Load',
        mobileNum: 1234567, // API đòi số, không phải chuỗi
        zipCode: '12345',
        streetAddress: `${i} Load St`,
        city: 'Hanoi',
        state: 'HN',
        country: 'VN',
      }),
      params
    );

    const card = http.post(
      `${BASE_URL}${ENDPOINTS.cards}`,
      JSON.stringify({
        fullName: 'K6 Load',
        cardNum: '4111111111111111',
        expMonth: 12,
        // Model Card chặn expYear dưới ~2080 (probe: 2027 → 400). Dùng hằng số
        // để khỏi tốn thời gian debug lại lỗi 400 vô duyên này.
        expYear: MIN_CARD_EXP_YEAR,
      }),
      params
    );

    if (addr.status !== 201 || card.status !== 201) {
      throw new Error(
        `setup: tạo địa chỉ/thẻ cho ${email} thất bại (${addr.status}/${card.status})`
      );
    }

    users.push({
      email,
      token: auth.token,
      bid: auth.bid,
      addressId: addr.json('data.id'),
      cardId: card.json('data.id'),
    });
  }

  return { productIds, buyableIds, users };
}

// ---------------------------------------------------------------------------
// 4. Luồng duyệt — 70% VU
// ---------------------------------------------------------------------------
// Bản gọn hơn Scenario A (browse-products.js) một cách CÓ Ý: ở file này, traffic
// duyệt tồn tại để tạo tải nền thực tế cho luồng mua, không phải để đo chi tiết
// từng bước duyệt. Muốn số liệu chi tiết của luồng duyệt thì đọc Scenario A —
// đo lại ở đây chỉ tạo ra hai nguồn số liệu cho cùng một thứ.
export function browseFlow(data) {
  group('Duyệt sản phẩm (không đăng nhập)', function () {
    const listRes = http.get(`${BASE_URL}${ENDPOINTS.products}`, jsonParams(undefined, 'Catalog'));

    check(listRes, {
      'catalog: status 200': (r) => r.status === 200,
      'catalog: có sản phẩm': (r) => {
        try {
          return r.json('data').length > 0;
        } catch {
          return false;
        }
      },
    });

    sleep(THINK_TIME);

    // Mở 1 sản phẩm bất kỳ — id lấy từ setup(), không hardcode.
    const id = data.productIds[Math.floor(Math.random() * data.productIds.length)];
    const detailRes = http.get(
      `${BASE_URL}${ENDPOINTS.product(id)}`,
      jsonParams(undefined, 'ProductDetail')
    );

    check(detailRes, {
      'detail: status 200': (r) => r.status === 200,
      'detail: trả đúng sản phẩm đã mở': (r) => {
        try {
          return r.json('data.id') === id;
        } catch {
          return false;
        }
      },
    });
  });

  sleep(THINK_TIME);
}

// ---------------------------------------------------------------------------
// 5. Luồng mua hàng — 30% VU
// ---------------------------------------------------------------------------
export function buyFlow(data) {
  // Mỗi VU dùng user riêng của mình. `__VU - 1` vì __VU bắt đầu từ 1.
  // Phép `%` chỉ để chống tràn mảng (không nên xảy ra vì pool cấp đủ
  // TOTAL_VUS) — thà dùng lại 1 user còn hơn crash giữa lần chạy.
  const me = data.users[(__VU - 1) % data.users.length];

  // ---- Bước 1: xem hàng rồi chọn ----
  // Người mua cũng phải duyệt trước khi mua — bỏ bước này thì luồng "mua" đo
  // thiếu phần đọc mà thực tế luôn có.
  let chosenId = null;

  group('1. Chọn sản phẩm', function () {
    const res = http.get(`${BASE_URL}${ENDPOINTS.products}`, jsonParams(undefined, 'Catalog'));

    const ok = check(res, {
      'catalog: status 200': (r) => r.status === 200,
    });

    if (ok) {
      // Chọn ngẫu nhiên từ pool CÒN HÀNG (`buyableIds`, không phải
      // `productIds`) để các VU không tranh nhau cùng 1 row sản phẩm — nếu mọi
      // VU mua cùng 1 món, ta đo tranh chấp của 1 row thay vì đo luồng mua.
      chosenId = data.buyableIds[Math.floor(Math.random() * data.buyableIds.length)];
    }
  });

  if (!chosenId) {
    sleep(THINK_TIME);
    return;
  }

  sleep(THINK_TIME);

  // ---- Bước 2: thêm vào giỏ ----
  let added = false;

  group('2. Thêm vào giỏ hàng', function () {
    const res = http.post(
      `${BASE_URL}${ENDPOINTS.basketItems}`,
      JSON.stringify({
        ProductId: chosenId,
        // API đòi BasketId dạng CHUỖI (khớp cách src/api/basket.api.ts gửi).
        BasketId: String(me.bid),
        quantity: 1,
      }),
      jsonParams(me.token, 'AddToBasket')
    );
    addToBasketDuration.add(res.timings.duration);

    added = check(res, {
      'add: status 200': (r) => r.status === 200,
      // Check nội dung, không chỉ status: xác nhận món vừa thêm đúng là món đã
      // chọn VÀ vào đúng giỏ của mình. Nếu mã nguồn lẫn basket id giữa các
      // user (lỗi nghiêm trọng, hay xuất hiện khi tải cao), check này đỏ ngay
      // còn status vẫn 200.
      'add: đúng sản phẩm, đúng giỏ của mình': (r) => {
        try {
          return (
            r.json('data.ProductId') === chosenId &&
            String(r.json('data.BasketId')) === String(me.bid)
          );
        } catch {
          return false;
        }
      },
    });
  });

  if (!added) {
    sleep(THINK_TIME);
    return;
  }

  sleep(THINK_TIME);

  // ---- Bước 3: xem lại giỏ trước khi thanh toán ----
  group('3. Xem lại giỏ hàng', function () {
    const res = http.get(`${BASE_URL}${ENDPOINTS.basket(me.bid)}`, jsonParams(me.token, 'Basket'));

    check(res, {
      'basket: status 200': (r) => r.status === 200,
      'basket: có hàng trong giỏ': (r) => {
        try {
          return r.json('data.Products').length > 0;
        } catch {
          return false;
        }
      },
    });
  });

  sleep(THINK_TIME);

  // ---- Bước 4: thanh toán ----
  group('4. Thanh toán', function () {
    const res = http.post(
      `${BASE_URL}${ENDPOINTS.checkout(me.bid)}`,
      JSON.stringify({
        couponData: null,
        orderDetails: {
          paymentId: me.cardId,
          addressId: me.addressId,
          deliveryMethodId: STANDARD_DELIVERY_ID,
        },
      }),
      jsonParams(me.token, 'Checkout')
    );
    checkoutDuration.add(res.timings.duration);

    check(res, {
      'checkout: status 200': (r) => r.status === 200,
      // Mã xác nhận đơn là bằng chứng duy nhất đơn đã được tạo thật. Chỉ check
      // status 200 là không đủ: probe cho thấy checkout trên giỏ RỖNG cũng trả
      // 200 kèm mã xác nhận — tức là app không chặn đơn rỗng. Ta vẫn phải
      // check mã này để bắt trường hợp 200 mà body không có đơn.
      'checkout: có mã xác nhận đơn': (r) => {
        try {
          return typeof r.json('orderConfirmation') === 'string';
        } catch {
          return false;
        }
      },
    });
  });

  sleep(THINK_TIME);
}

// ---------------------------------------------------------------------------
// GHI CHÚ: 3 loại executor và vì sao chọn `ramping-vus` ở đây (việc 2.11)
// ---------------------------------------------------------------------------
// Câu này hay bị hỏi khi thấy k6 trong CV, nên ghi lại cho rõ:
//
// `constant-vus` — giữ đúng N VU trong suốt thời gian chạy. Mỗi VU chạy xong 1
//   iteration là bắt đầu ngay iteration kế tiếp.
//   Dùng khi: muốn một mức tải phẳng, không quan tâm giai đoạn tăng tải.
//
// `ramping-vus` — tăng/giảm số VU theo `stages`. Đang dùng ở file này.
//   Dùng khi: muốn thấy hệ thống phản ứng thế nào khi tải TĂNG DẦN (nghẽn
//   thường xuất hiện ở đoạn tăng, không phải ở mức đỉnh), và muốn số liệu so
//   sánh được với Scenario A/B — hai file đó cũng dùng `stages` cùng hình dáng.
//
// `constant-arrival-rate` — giữ đúng N iteration mỗi giây, k6 TỰ cấp thêm VU
//   (tới giới hạn `maxVUs`) nếu response chậm làm iteration lâu hơn.
//
// Khác biệt quan trọng nhất, nằm ở chữ "arrival":
//
//   Với *-vus, throughput PHỤ THUỘC response time. 10 VU, mỗi iteration 100ms
//   → ~100 req/s. App chậm đi còn 500ms/iteration → tự động chỉ còn ~20 req/s.
//   Nghĩa là app càng chậm, test càng nhẹ tay với nó — đúng ngược với thực tế.
//
//   Người dùng thật KHÔNG chờ xong request này mới gửi request sau. Họ đến theo
//   nhịp riêng của họ. App chậm đi thì request vẫn tiếp tục dồn vào, hàng đợi
//   dài ra, và đó chính là cách hệ thống thật sụp. `constant-arrival-rate` mô
//   phỏng đúng điều đó: ta khai "80 req/s" và k6 giữ 80 req/s bất kể app chậm
//   cỡ nào.
//
// Vì sao file này vẫn dùng `ramping-vus`: mục tiêu ở đây là so sánh được với
// Scenario A/B (cùng mốc VU, cùng hình dáng stage). Khi nào nên đổi sang
// arrival-rate: khi có một con số throughput mục tiêu từ nghiệp vụ ("hệ thống
// phải chịu 500 đơn/phút") — lúc đó khai thẳng tốc độ đó mới là bài test đúng,
// vì VU không phải thứ nghiệp vụ nói tới.
