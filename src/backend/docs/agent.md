# Agent HAutoML

Hệ thống đa agent cho AutoML: *"người dùng nhập prompt → các agent thao tác
ngầm → chỉ trả kết quả cuối"*. Đi được trọn vòng: dataset → phân tích →
chọn config → huấn luyện → theo dõi job → kích hoạt → dự đoán.

Sơ đồ: `docs/hautoml-multi-agent-detailed.drawio`, trang **1 · Tổng quan**.

## Kiến trúc

Agent Manager nói chuyện với người dùng và uỷ thác cho 5 sub-agent chuyên trách (Prompt, Data, Model,
Operation, SQL).
Mỗi agent là **một vòng LLM riêng**: system prompt riêng (SKILL.md của nó), tập
tool riêng, và chỉ Manager thấy lịch sử hội thoại.

```
                         Agent Manager   phân tích · uỷ thác · kiểm định
                               │
      ┌───────────────┬────────┴───────┬──────────────────┐
      ▼               ▼                ▼                  ▼
 ① Prompt Agent  ② Data Agent  ──▶ ③ Model Agent    ④ Operation Agent
   R = JSON 6 khoá  hồ sơ dữ liệu    submit_config     start_training(config_id)
                                         │                  ▲        │
                                         ▼                  │        ▼
                                 validate_config.py ──config hợp lệ  JobWatcher
                                   (kiểm bằng CODE)                  get_job_info
                                                                     tới khi status ≠ 0
```

Dữ liệu đi giữa các agent (`team.Handoff`) do **code** chuyển, không phải LLM
chép lại:

| Mũi tên | Cái gì đi qua | Chốt bằng code |
|---|---|---|
| Prompt Agent → Manager | R: `user, problem, dataset, model, knowledge, service` + `missing` | `normalize_requirements`: chỉ giữ dataset ID có thật, ràng buộc so sánh được |
| Data Agent → Model Agent | kết quả `get_dataset_schema` | tự đọc lại nếu Manager bỏ qua Data Agent |
| Model Agent → Operation Agent | `config_id` | chỉ có `config_id` khi config qua `validate_config.py`, và cột mục tiêu do người dùng chọn (trong R, hoặc tin nhắn nói rõ "target X" / "dự đoán X" - chỉ nhắc tên cột thì không tính) hoặc là ứng viên duy nhất |
| Operation Agent → backend | `start_training(config_id)` | không nhận config tự điền, không chạy trùng; mọi tool tự thử lại lỗi tạm thời của backend (`tools._call`) |
| Watcher → Manager | `[Sự kiện] Job ... đã huấn luyện xong` + kiểm định | so `best_score` với ràng buộc trong R |

```
src/backend/src/modules/agent/      ← module của backend, gắn vào src/main.py
├── __init__.py        ← xuất router `agent`, AgentBodyLimitMiddleware, shutdown_agent
├── router.py          ← HTTP + SSE /api/v1/agent/* cho trang /agent trên frontend
├── schemas.py         ← model request/response của router
├── service.py         ← phiên chat trong RAM, hạn mức theo người dùng, lượt chat, upload
├── middlewares.py     ← giới hạn body cho route agent
├── uploads.py         ← kiểm và lưu file dataset tải lên từ trang /agent
├── cli.py             ← chạy một lượt rồi thoát
│      │
│      ▼
├── engine/            ← lõi agent, không phụ thuộc HTTP
│   ├── chat.py        ← ChatSession: Agent Manager + lịch sử + phiên đăng nhập
│   ├── team.py        ← uỷ thác cho 5 sub-agent, Handoff giữa các agent
│   ├── actions.py     ← hành động thật chờ người dùng bấm xác nhận (PendingAction)
│   ├── agent_openai.py← sổ đăng ký tool + vòng tool-calling dùng chung
│   ├── events.py      ← kênh sự kiện (tiến độ, job) → SSE
│   ├── prompts.py     ← system prompt riêng cho từng agent
│   ├── skills.py      ← nạp SKILL.md, references/, scripts/
│   ├── ids.py         ← sửa ID mà LLM chép sai (tất định, không gọi LLM)
│   ├── rows.py        ← khôi phục dòng dữ liệu LLM chép sai khi gọi predict
│   └── tools.py       ← Python thuần. Chuẩn hoá kết quả, che token, không raise
│      │
│      ▼
├── repository.py      ← tầng MongoDB: phiên (tbl_AgentSession), nhật ký (tbl_AgentEvent), watch (tbl_AgentWatch)
├── persistence.py     ← snapshot trí nhớ làm việc của phiên (JSON thuần) để lưu / nạp lại
├── event_log.py       ← ghi nhật ký sự kiện hiển thị của phiên (nền, theo lô) để phát lại lịch sử
├── jobs/
│   ├── watcher.py     ← theo dõi job nền, kiểm định kết quả theo R
│   └── watch_store.py ← lưu job đang theo dõi vào MongoDB `tbl_AgentWatch` (sống qua restart)
├── clients/
│   ├── api_client.py  ← chỗ DUY NHẤT gửi HTTP tới API backend
│   ├── providers.py   ← dựng client theo provider, bật Langfuse
│   └── tracing.py     ← ghi trace Langfuse (tuỳ chọn)
│
└── skills/            ← mỗi thư mục là MỘT agent
    ├── agent-manager/ │ prompt-agent/ │ data-agent/ │ model-agent/ │ operation-agent/ │ sql-agent/
    └── <tên>/SKILL.md + references/ + scripts/
```

`skills/<tên>/SKILL.md` của mỗi agent: phần thân là system prompt của agent
đó, `tools:` là tập tool **duy nhất** agent đó được gọi. `references/` nạp theo
nhu cầu qua tool `read_reference`, `scripts/` là code gọi từ `engine/tools.py`.

Các tầng tách rời có chủ đích: `tools.py` + `api_client.py` là Python thuần,
gọi trực tiếp được mà không cần LLM hay API key. Agent không import code
backend - chỉ gọi API qua HTTP (vào chính tiến trình backend đang chạy nó) - nên
backend đổi cấu trúc thư mục thì chỉ phải sửa `clients/api_client.py`.

Các quy tắc được cài sẵn trong `tools.py`:

1. **Token không bao giờ đi qua LLM.** Token nằm trong client, các tool tự dùng.
2. **`user_id` cũng không đi qua LLM.** Các endpoint dữ liệu cần `user_id`, và
   backend trả 403 nếu nó không khớp token. LLM không biết ID thật nên sẽ bịa ra
   -> `_ensure_user_id()` tự gọi `/me` một lần rồi cache trong client.
3. **Tool không raise.** Lỗi thành `{"ok": false, "status_code": ..., "error": ...}`
   để agent đọc được và tự xử lý, thay vì làm vỡ vòng lặp.
4. **Tự kiểm quyền sở hữu job.** `get_job_info`, `activate_model`, `predict` chỉ
   chạy trên job nằm trong danh sách job của chính người dùng - backend kiểm rất
   lỏng (xem "Lỗi phía backend" bên dưới).

## Cài đặt

Agent dùng chung môi trường với backend: `openai` và `langfuse` đã có trong
`src/backend/requirements.txt`, không cần cài gì thêm.

Muốn dùng model của Anthropic thì đi qua OpenRouter với
`LLM_MODEL=anthropic/claude-sonnet-4.6` - không cần SDK riêng.

## Cấu hình

Viết thẳng vào `src/backend/.env` (chạy bằng Docker thì compose nạp file này vào container), **không cần
`export`**. Các biến riêng của agent được khai trong `src/config/settings.py`, class `AgentSettings`
(`settings.AGENT`), giống các nhóm cấu hình khác của backend; tên biến môi trường giữ nguyên. Settings giữ giá trị
thô, chỗ dùng trong agent tự đọc số và rơi về mặc định khi giá trị sai, nên gõ nhầm một biến agent không làm
backend không khởi động được. Key của nhà cung cấp LLM (`GEMINI_API_KEY`, `OPENAI_API_KEY`...) và `LANGFUSE_*`
thì `clients/providers.py` đọc thẳng từ môi trường (mỗi provider có vài tên biến thay thế, SDK cũng tự đọc), nên
`providers.py` vẫn gọi `load_dotenv()` cho lúc chạy ngoài Docker:

```dotenv
LLM_PROVIDER=google
GEMINI_API_KEY=...
```

Lưu phiên (xem "Lưu phiên và lịch sử chat"):

```dotenv
AGENT_SESSION_TTL_DAYS=30      # phiên chat hết hạn (và bị MongoDB xoá) sau chừng này ngày kể từ lần dùng cuối; sai / thiếu -> 30
# AGENT_SESSION_STORE=memory   # chỉ lưu RAM (CLI, test): không có lịch sử, API lịch sử trả 503
```

Nên **để trống `LLM_MODEL`** - khi đó mỗi provider tự dùng model mặc định đúng
của mình. Nếu đặt cứng, slug phải thuộc về provider đang chọn, nếu không sẽ gửi
slug của bên này tới endpoint của bên kia:

```dotenv
# đúng
LLM_PROVIDER=openrouter
LLM_MODEL=anthropic/claude-sonnet-4.6
# sai - slug Claude gửi tới endpoint Google
LLM_PROVIDER=google
LLM_MODEL=anthropic/claude-sonnet-4.6
```

Xem mục "Agent" trong `src/backend/.env.example` để biết đủ các biến. `.env` đã nằm trong `.gitignore` nên key
thật không bị commit.

| Biến | Ý nghĩa |
|---|---|
| `LLM_PROVIDER` | `openrouter` (mặc định), `google`, `openai`, `fpt`, `azure`, `ollama` |
| `LLM_MODEL` | Slug model, mặc định theo provider |
| `OPENROUTER_API_KEY` | Key OpenRouter |
| `GEMINI_API_KEY` | Key Google AI Studio (hoặc `GOOGLE_API_KEY`) |
| `FPT_API_KEY` | Key FPT AI. Provider `fpt` không có model mặc định - bắt buộc đặt `LLM_MODEL` |
| `FPT_BASE_URL` | URL API của FPT, mặc định `https://token-api.fpt.ai/v1`. Đặt đúng URL ghi ở trang lấy key nếu khác |
| `ANTHROPIC_API_KEY` | Key Anthropic |
| `HAUTOML_BASE_URL` | Địa chỉ chính backend mà agent gọi (không kèm `/api/v1`), mặc định `http://localhost:9999`. Chạy backend ngoài Docker ở cổng khác thì đặt `http://localhost:<BACKEND_PORT>`; `deploy/docker-compose.yml` tự đặt |
| `HAUTOML_API_PREFIX` | Tiền tố API, mặc định `/api/v1` |
| `AGENT_USER` / `AGENT_PASSWORD` | Chỉ cho chat ở terminal (`src.modules.agent.engine.chat`, `src.modules.agent.cli`): tài khoản agent tự đăng nhập. Server cho frontend KHÔNG dùng - luôn dùng token của người đang đăng nhập web |
| `AGENT_TURN_TOKEN_BUDGET` | Trần token cho một lượt chat (Manager + sub-agent cộng lại), mặc định 150000. Vượt trần thì agent dừng và báo người dùng |
| `AGENT_JOB_POLL_SECONDS` | Chu kỳ watcher hỏi trạng thái job, mặc định 20 giây |
| `AGENT_LLM_TIMEOUT` | Thời gian chờ tối đa của MỘT lần gọi LLM (giây), mặc định 300 - và không vượt thời gian còn lại của lượt |
| `AGENT_TURN_DEADLINE_SECONDS` | Thời gian tối đa của MỘT lượt chat, mặc định 600. Quá hạn thì lượt dừng ở bước kế tiếp và báo người dùng (không giữ phiên / thread hàng chục phút khi provider treo) |
| `AGENT_LLM_MAX_RETRIES` | Số lần thử lại lỗi LLM tạm thời (mạng, timeout, 408/409/429/5xx), mặc định 5; chờ theo `Retry-After` / luỹ thừa, trong hạn của lượt. SDK không tự thử lại (`max_retries=0`) |
| `AGENT_ACTION_TTL_SECONDS` | Hạn của thẻ xác nhận hành động (huấn luyện, bật / tắt model, bật tự kích hoạt), mặc định 1800 |
| `AGENT_TEMPERATURE` | Tuỳ chọn, 0-2: gửi kèm mọi lời gọi LLM để kết quả ổn định giữa các lần chạy. Không đặt thì theo mặc định của provider |
| `AGENT_HISTORY_FULL_TURNS` | Số lượt chat gần nhất Manager giữ đủ các bước tool, mặc định 4. Lượt cũ hơn chỉ còn câu hỏi và câu trả lời cuối, để phiên dài không vượt trần token |
| `AGENT_MAX_CONCURRENT_TURNS` | Số lượt chat chạy song song tối đa trên server (pool thread riêng), mặc định 32. Lượt vượt mức xếp hàng chờ |
| `HAUTOML_SYSTEM_MODELS_DIR` | Thư mục chứa `classification.yml` / `regression.yml` / `time_series.yml` khi agent chạy tách khỏi backend. Mặc định tự tìm trong `src/backend/assets/` (rồi `assets/system_models/` của cấu trúc cũ) |

### Azure OpenAI

Azure là ngoại lệ so với ba provider kia: xác thực bằng header `api-key` chứ
không phải `Authorization: Bearer`, cần `api-version`, và **"model" thực chất là
tên deployment** bạn tự đặt trên portal. Vì vậy nó dùng class `AzureOpenAI`
riêng - `providers.build_client()` lo việc này, tầng agent không cần biết.

Chỉ có key là chưa đủ, cần 3 thứ nữa:

```dotenv
LLM_PROVIDER=azure
AZURE_OPENAI_API_KEY=...
AZURE_OPENAI_ENDPOINT=https://<tên-resource>.openai.azure.com/
AZURE_OPENAI_DEPLOYMENT=<tên-deployment-của-bạn>
# AZURE_OPENAI_API_VERSION=   # bỏ trống -> dùng bản GA 2024-10-21
```

| Biến | Bắt buộc | Ghi chú |
|---|---|---|
| `AZURE_OPENAI_API_KEY` | ✅ | hoặc `AZURE_API_KEY` |
| `AZURE_OPENAI_ENDPOINT` | ✅ | hoặc `AZURE_ENDPOINT` |
| `AZURE_OPENAI_DEPLOYMENT` | ✅ | hoặc `LLM_MODEL`, hoặc `--model` |
| `AZURE_OPENAI_API_VERSION` | — | hoặc `OPENAI_API_VERSION`; mặc định `2024-10-21` |

Thiếu cái nào thì `providers.resolve()` báo rõ cái đó ngay từ đầu, không để đến
lúc gọi API mới lỗi.

Hai lưu ý:

- Biến đã `export` ngoài shell **thắng** giá trị trong `.env` (`load_dotenv()`
  mặc định không ghi đè). Sửa `.env` mà không thấy tác dụng thì kiểm tra
  `echo $LLM_MODEL` xem có biến cũ còn sót không.
- `src/backend/.env` cũng được `src/backend/deploy/docker-compose.yml` nạp vào container backend,
  nên key LLM sẽ có mặt trong đó. Chạy cục bộ thì không sao, nhưng đừng dùng
  file này cho môi trường production dùng chung.

Slug model thay đổi theo thời gian - tra tại [openrouter.ai/models](https://openrouter.ai/models)
hoặc [ai.google.dev](https://ai.google.dev/gemini-api/docs/models). Nếu gặp lỗi
`model not found`, gần như chắc chắn là slug đã cũ.

### Ollama tự host

Provider `ollama` gọi thẳng API gốc `/api/chat` của Ollama (`clients/ollama.py`), không qua `/v1` chuẩn OpenAI:
server tự host thường chỉ mở `/api/*`, và qua `/v1` không đặt được độ dài context theo từng request - Ollama mặc định
chỉ vài nghìn token và **cắt prompt không báo lỗi**, trong khi một lượt của agent cần hàng chục nghìn. API gốc nhận
`options.num_ctx` và `keep_alive` trong từng request nên agent tự đặt, không cần vào server.

```dotenv
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=https://llm.example.org   # có hay không /api (hoặc /v1) ở cuối đều được
LLM_MODEL=mimo-v2.6                       # đúng tên trên server (GET /api/tags)
# OLLAMA_NUM_CTX=65536                    # độ dài context gửi kèm mỗi request
AGENT_HISTORY_TOKEN_BUDGET=40000          # lịch sử Manager vừa num_ctx (mặc định 60000 là cho model context lớn)
# OLLAMA_KEEP_ALIVE=30m                   # giữ model trong bộ nhớ sau lời gọi; số nguyên = giây, -1 = mãi
# OLLAMA_API_KEY=                         # chỉ khi proxy trước Ollama đòi Authorization: Bearer
```

| Biến | Bắt buộc | Ghi chú |
|---|---|---|
| `OLLAMA_BASE_URL` | ✅ | Địa chỉ server Ollama. Backend chạy trong Docker thì `localhost` là chính container - dùng IP / domain của máy chạy Ollama |
| `LLM_MODEL` | ✅ | Không có model mặc định |
| `OLLAMA_NUM_CTX` | | Mặc định 65536; sai / không dương thì về mặc định. Không vượt `context_length` của model (`POST /api/show`). Server thiếu VRAM thì hạ xuống (vd 32768) và hạ `AGENT_HISTORY_TOKEN_BUDGET` theo (vd 16000) |
| `AGENT_HISTORY_TOKEN_BUDGET` | | Nên đặt khoảng 60% `OLLAMA_NUM_CTX` (40000 với 65536): phần còn lại cho prompt hệ thống, schema tool, kết quả tool trong lượt và câu trả lời |
| `OLLAMA_KEEP_ALIVE` | | Mặc định `30m` |
| `OLLAMA_API_KEY` | | Tuỳ chọn; Ollama không kiểm key |

**Prompt dài hơn context:** Ollama không báo lỗi mà âm thầm bỏ bớt tin nhắn cũ. Vì vậy trước khi gửi, client ước
lượng prompt (messages + tools, ~3 ký tự / token); vượt `OLLAMA_NUM_CTX` trừ phần chừa cho câu trả lời (tối đa 8192,
không quá 1/8) thì báo lỗi 400 `context_length_exceeded` như provider khác - agent rút gọn lịch sử rồi chạy lại, vẫn
vượt thì báo người dùng mở cuộc trò chuyện mới. Ước lượng có thể hụt với tiếng Việt: khi Ollama báo đã dùng hết
context, log server có cảnh báo `Ollama dùng hết context` - gặp thì tăng `OLLAMA_NUM_CTX` hoặc hạ
`AGENT_HISTORY_TOKEN_BUDGET`.

Model phải hỗ trợ tool calling (`POST /api/show` -> `capabilities` có `"tools"`). Ollama không có `tool_choice`:
chỗ nào agent cần "không gọi tool" thì request không gửi `tools`. Phần `thinking` của model suy luận bị bỏ, không gửi
lại ở lượt sau. Lỗi HTTP / mạng ra đúng các lớp lỗi của thư viện openai nên vẫn được thử lại như provider khác. Lời gọi
Ollama không hiện thành generation trên Langfuse (chỉ còn các bước agent / tool).

Server Ollama dùng chung với người khác: nếu hai bên gửi `num_ctx` khác nhau, Ollama nạp lại model mỗi lần đổi qua
lại - mỗi lượt chậm thêm vài giây.

## Lưu phiên và lịch sử chat

Phiên chat được lưu vào MongoDB (cùng database của backend) để sống qua restart / deploy và để thanh bên
`/agent` liệt kê, mở lại, đổi tên, xoá các cuộc trò chuyện cũ. Frontend KHÔNG còn giữ transcript trong
`sessionStorage`: lịch sử luôn lấy từ server, id phiên đang mở nằm trên URL dạng `?s=<session_id>`.

| Collection | Chứa gì |
|---|---|
| `tbl_AgentSession` | Mỗi phiên một document: chủ phiên (`owner`), tiêu đề, preview, thời điểm tạo / dùng cuối, số lượt, snapshot trí nhớ làm việc (messages, handoff, thẻ xác nhận, ...), hạn (`expires_at`). Ghi cuối mỗi lượt; phiên mới còn được ghi một lần trước lượt đầu (tiêu đề tạm từ câu hỏi) để có ngay trong danh sách và mở lại được giữa lượt |
| `tbl_AgentEvent` | Nhật ký hiển thị, chỉ ghi thêm: sự kiện đúng dạng SSE (`seq`, `type`, ...) để frontend dựng lại cuộc trò chuyện. Khoá duy nhất (`session_id`, `seq`) |
| `tbl_AgentWatch` | Job đang được theo dõi: mỗi bản ghi là một (owner, job_id) cùng phiên tạo ra nó và tham số theo dõi (kể cả lời hứa tự kích hoạt). Xoá khi job có kết quả cuối; bản ghi không ai nhận sau 7 ngày bị bỏ. Thay cho SQLite và `AGENT_STATE_DIR` trước đây |

Mọi truy vấn lọc theo chủ phiên: phiên của người khác coi như không tồn tại.

**Không bao giờ lưu:** access token đăng nhập; token gốc của thẻ xác nhận (chỉ lưu SHA-256); `sample_rows`
(chỉ giữ danh sách `dataset_id`, Model Agent tự đọc lại schema khi cần); sự kiện `llm_call`; các tham số tool
không phải ID (có thể chứa dữ liệu người dùng).

**TTL:** `AGENT_SESSION_TTL_DAYS` (mặc định 30) tính từ lần dùng cuối - mỗi lượt và mỗi kết quả job gia hạn.
Giá trị không phải số nguyên dương hoặc thiếu thì dùng 30. MongoDB tự xoá phiên và nhật ký hết hạn.

**`AGENT_SESSION_STORE=memory`:** chỉ giữ trong RAM (CLI, test), không ghi MongoDB và không có watch bền. Các
endpoint lịch sử khi đó trả 503 `history_unavailable`. Mặc định (không đặt) là MongoDB.

**MongoDB chậm hoặc chết:** chat vẫn chạy bình thường, chỉ mất bản lưu bền. Lỗi ghi phiên được log
`persist_error`, lỗi ghi nhật ký log `event_log_error` (sự kiện ở lại hàng đợi, ghi lại khi MongoDB sống lại).
Lỗi kết nối đầu tiên mở một circuit breaker dùng chung cho lưu phiên và nhật ký: trong lúc mở, các lệnh bỏ qua
ngay thay vì chờ `serverSelectionTimeoutMS` mỗi lần; hết thời gian chờ thì thử lại. API lịch sử trong lúc đó
trả 503 `history_unavailable`.

**Khôi phục sau restart:** khi chủ phiên quay lại (mở phiên bằng `POST /api/v1/agent/events`), phiên được nạp từ
snapshot, không chạy lượt nào và không gọi LLM. Thẻ xác nhận còn hạn được cấp token mới; thẻ quá hạn chuyển
`expired`. Lượt đang chạy dở lúc server tắt chỉ được báo là bị gián đoạn, KHÔNG chạy lại. Job còn theo dõi
(`tbl_AgentWatch`) được nhận lại vào đúng phiên đã tạo ra nó.

## Chạy

### Cách chính - cùng backend

Agent là một module của backend: API `/api/v1/agent/*` nằm trong cùng tiến trình,
cùng cổng (9999) và cùng image `deploy/Dockerfile` với mọi API khác - không có
service hay container riêng.

```bash
# ở thư mục gốc repo
docker network create hautoml_net        # một lần: compose khai mạng này là external
docker compose --env-file src/backend/.env -f src/backend/deploy/docker-compose.yml \
  up -d --build mongo minio kafka mqtt hautoml-service hautoml-consumer
```

Hoặc chạy backend ngoài Docker:

```bash
cd src/backend
python -m src.main
```

- **Backend phải chạy MỘT tiến trình** (không `--workers` > 1): phiên chat, job
  đang theo dõi và thẻ chờ xác nhận nằm trong RAM của tiến trình.
- Agent gọi API backend qua HTTP bằng token của người dùng, tức là gọi vào
  chính tiến trình đang chạy nó. Compose đặt `HAUTOML_BASE_URL=http://localhost:9999`
  cho `hautoml-service`; chạy ngoài Docker ở cổng khác 9999 thì tự đặt biến này.
- Danh mục model `assets/classification.yml` / `regression.yml` / `time_series.yml`
  mà tool `list_models` đọc đã có sẵn trong image backend.
- `--env-file`: broker MQTT lấy `MQTT_USERNAME` / `MQTT_PASSWORD` lúc compose
  nội suy; thiếu cờ này broker dùng mật khẩu mặc định, lệch với backend.
- Container backend luôn nghe cổng 9999 (compose map `9999:9999`), nên
  `BACKEND_PORT` trong `.env` phải là 9999 khi chạy bằng Docker.
- CORS của agent là CORS của backend (`BACKEND_CORS_ORIGINS`).

Agent dùng API v1 (`/api/v1/...`) - image cũ `optivisionlab/hautoml:v2.2` ở cổng
9996 KHÔNG còn tương thích. Frontend (`src/frontend`) chạy riêng; mở web, đăng
nhập, chọn **Agent AI** ở thanh bên trái (trang `/agent`). Trang chỉ dùng được
khi đã đăng nhập: agent thao tác bằng token của chính phiên web đó.

URL mặc định: frontend `http://localhost:3000`, backend (kể cả agent)
`http://localhost:9999`. Khi mở web từ máy khác, đặt `NEXT_PUBLIC_BASE_API` và
`NEXTAUTH_URL` của frontend theo địa chỉ mà trình duyệt truy cập được; thêm
website đó vào `BACKEND_CORS_ORIGINS` trong `src/backend/.env`. NextAuth trong
container dùng `INTERNAL_API_URL` để đăng nhập và làm mới token; phiên web tự
kiểm tra token mỗi 60 giây để watcher tiếp tục chạy.

Sửa code hoặc `.env` thì build / tạo lại container backend (`restart` không
nạp lại `.env`):

```bash
docker compose --env-file src/backend/.env -f src/backend/deploy/docker-compose.yml \
  up -d --build --no-deps hautoml-service
```

### Chat ở terminal - không cần frontend

```bash
cd src/backend
python -m src.modules.agent.engine.chat
```

Terminal không có phiên web nên agent tự đăng nhập bằng `AGENT_USER` /
`AGENT_PASSWORD` trong `.env` (tài khoản phải đã xác thực email). Terminal hiện
từng bước: agent nào được giao việc gì, nó gọi tool nào:

```
Bạn > dataset của tôi có những cột gì
  ▸ Data Agent: Liệt kê dataset rồi phân tích cột của dataset duy nhất
      · list_my_datasets({}) ✓
      · get_dataset_schema({"dataset_id": "6ac4be1f..."}) ✓
Agent > Dataset aus_credit_train có 552 dòng, 15 cột: A1 ... A15.
```

Lệnh trong lúc chat: `/cost` (token đã dùng), `/tools` (tool của từng agent),
`/jobs` (job đang theo dõi), `/reset` (xoá lịch sử, giữ đăng nhập), `/exit`.

Chạy một lượt rồi thoát, hoặc đổi provider/model ngay trên dòng lệnh:

```bash
python -m src.modules.agent.cli "tôi có dataset nào"
python -m src.modules.agent.cli --provider google "..."
```

## Tool theo agent

| Agent | Tool | Endpoint / ghi chú |
|---|---|---|
| Manager | `ask_prompt_agent` `ask_data_agent` `ask_model_agent` `ask_operation_agent` `ask_sql_agent` | Uỷ thác, không gọi API trực tiếp |
| Prompt Agent | *(không tool)* | Một lượt LLM trả JSON R |
| Data Agent | `list_my_datasets` | `GET /datasets` (lật hết các trang) |
| | `get_dataset_info` | `GET /datasets/{id}` - metadata, **không có tên cột** |
| | `get_dataset_schema` | `/datasets/{id}` + `/data` + `/features` cho cả classification lẫn regression; cột ngày giờ đọc được thì thêm `time_columns` và ứng viên target time_series. Kết quả tự chuyển cho Model Agent |
| Model Agent | `list_metrics` | Đọc `metric_list` trong yml (backend v1 không có endpoint metric) |
| | `list_models` | Đọc `assets/classification.yml` / `regression.yml` / `time_series.yml` qua `scripts/model_catalog.py` |
| | `submit_config` | Dựng config + `validate_config.py`. Hợp lệ → `config_id`. Chặn cột mục tiêu người dùng chưa chọn khi có nhiều ứng viên. **Không train** |
| Operation Agent | `start_training` | Chỉ nhận `config_id`; tạo **thẻ xác nhận** - `POST /datasets/{id}/training` chạy khi người dùng bấm Xác nhận. Tự bật watcher |
| | `watch_job` | Bật theo dõi nền cho job đang chạy |
| | `list_my_jobs` | `GET /inference/jobs`, chỉ job của chính người dùng |
| | `get_job_info` | Bản ghi job tìm trong `GET /inference/jobs` (lọc job của mình); job xong thì kèm `score_source` đọc từ `GET /inference/jobs/{id}` |
| | `set_auto_activate` | Tắt / siết điều kiện: ngay. Bật / nới điều kiện: thẻ xác nhận |
| | `activate_model` | Thẻ xác nhận; bấm Xác nhận thì `PUT /inference/models/{id}/activation`. Chỉ job của mình và đã xong |
| | `predict` | `POST /inference/models/{id}/predict`, tối đa 50 mẫu, soát đủ cột trước khi gửi |
| Data + Model | `read_reference` | Đọc `skills/<tên>/references/*.md` |
| SQL Agent | `list_database_connections` | `GET /database-connections` - chỉ id, tên, loại; không host / mật khẩu |
| | `list_database_tables` `describe_database_table` | `/database-connections/{id}/tables`, `/describe` - metadata + vài dòng mẫu |
| | `preview_sql_query` `preview_mongo_query` | `/database-connections/{id}/preview` - truy vấn chỉ-đọc đã kiểm, ≤ 100 dòng (LLM thấy 20), trả `preview_id` |
| | `import_database_query` | `/database-connections/{id}/import` - kết quả thành dataset riêng (trần 50.000 dòng), ghi `Handoff.imported_datasets` |

## Nguồn dữ liệu ngoài: SQL Agent và Database Adapter

Ứng với khối "Database Adapter → SubAgent Generate SQL/NoSQL → Super Agent" của hướng nghiên
cứu HAgent + AutoML. Hỗ trợ **SQLite, DuckDB, PostgreSQL, MySQL, MongoDB**; các engine SQL khác
của `src/adapters/` vẫn dùng được cho tính năng nhập nguyên bảng cũ, chưa mở cho truy vấn tự do.

```
Người dùng tạo kết nối (giao diện / API, có mật khẩu)  ──▶  tbl_DatabaseConnection (mật khẩu mã hoá Fernet)
Manager ──ask_sql_agent──▶ SQL Agent:
   list_database_connections → list_database_tables → describe_database_table   (metadata)
   → preview_sql_query / preview_mongo_query   (backend: query_policy kiểm + query_runner chạy chỉ-đọc)
   → import_database_query                      (parquet → MinIO → tbl_Data, trả dataset_id thật)
Manager nhận imported_datasets ──▶ Prompt → Data → Model → Operation Agent (luồng AutoML có sẵn)
```

An toàn, theo lớp (mỗi lớp tự đứng được nếu lớp khác sót):

1. **Không lộ bí mật**: LLM chỉ cầm `connection_id` / `preview_id`. Mật khẩu mã hoá bằng
   `DB_CONNECTION_ENCRYPTION_KEY` (thiếu khoá = tính năng tắt), không bao giờ trả qua API.
   Kết nối của người khác trả 404.
2. **Bộ kiểm truy vấn** (`src/adapters/query_policy.py`): phân tích cú pháp bằng sqlglot, đúng
   một câu SELECT/UNION/CTE không đệ quy; chặn mọi lệnh ghi (kể cả trong CTE), `INTO`, `ATTACH`,
   `PRAGMA`, `COPY`, hàm đọc file/extension (`read_csv`, `load_extension`...), hàm bảng, bảng
   ngoài kết nối, schema khác. Câu được sqlglot sinh lại rồi bọc `SELECT * FROM (...) LIMIT n` -
   chạy câu chuẩn hoá, không chạy chuỗi gốc. MongoDB: chỉ `find` và stage
   `$match/$project/$sort/$limit/$skip/$group/$unwind/$count`; cấm `$where/$function/$out/$merge/$lookup`... ở mọi độ sâu.
3. **Bộ chạy chỉ-đọc** (`src/adapters/query_runner.py`): mỗi truy vấn chạy trong TIẾN TRÌNH CON
   có trần bộ nhớ (`DB_SOURCE_WORKER_MEMORY_MB`) và bị kill khi quá hạn - hàm như
   `repeat('x', 2e9)` cấp phát GB trong một dòng, `memory_limit` của DuckDB không chặn được.
   SQLite mở `mode=ro` + `query_only` + authorizer chặn ghi, catalog (`sqlite_master`...),
   database khác `main` và hàm nguy hiểm (danh sách bảng được phép do bộ kiểm ở bước 2 bảo đảm);
   DuckDB `read_only` + tắt truy cập file/mạng ngoài + khoá cấu hình. Kết quả vượt trần dung lượng
   (preview 8 MiB, import 64 MiB) bị từ chối. File database chỉ trong `DB_SOURCE_FILES_DIR` (chặn
   `..`, đường dẫn tuyệt đối, symlink). Endpoint cũ `/datasets/database/*` (giao diện còn dùng) với
   SQLite/DuckDB cũng đi qua bộ chạy này - view `read_csv('/file-ngoài')` không đọc được.
   MongoDB **mặc định tắt**: chỉ host trong `DB_SOURCE_MONGO_ALLOWED_HOSTS`, và database của chính
   HAutoML (`MONGODB.NAME`) luôn bị chặn (nó chứa tài khoản của mọi người).
   **PostgreSQL / MySQL** (`src/adapters/sql_server.py`, cũng trong tiến trình con) **mặc định tắt**:
   chỉ `host` / `host:port` trong `DB_SOURCE_SQL_ALLOWED_HOSTS` (ghim cả port; chuỗi nhiều host
   hay unix socket không lọt); database / schema hệ thống bị chặn. Ở server: transaction CHỈ ĐỌC,
   `statement_timeout` / `max_execution_time` (server tự dừng truy vấn khi bị huỷ), ép chế độ chuỗi
   khớp với sqlglot (Postgres `standard_conforming_strings=on`; MySQL bỏ `ANSI_QUOTES`,
   `NO_BACKSLASH_ESCAPES`, `PIPES_AS_CONCAT`) rồi đọc lại để xác nhận; MySQL tắt `LOAD DATA LOCAL`
   và nhiều câu một lần. Bộ kiểm thêm cho hai dialect này: cấm hint `/*+ */`, `@@biến` / `@biến`,
   `$1`, tiền tố bảng mã, hàm đọc file / ngủ / khoá / thông tin server (`pg_read_file`, `pg_sleep`,
   `dblink`, `query_to_xml`, `LOAD_FILE`, `SLEEP`, `BENCHMARK`, `version()`...) và `REPEAT`/`LPAD`
   (DoS bộ nhớ server). Tham số `:ten` được gắn thành literal trong cây cú pháp; mọi bảng được viết
   lại thành đúng tên trong metadata (Postgres kèm schema) để server không phân giải nhầm sang
   `pg_catalog`. Lỗi đăng nhập không lộ host / tài khoản; IP trong thông báo lỗi bị che.
4. **Giới hạn và toàn vẹn**: preview ≤ 100 dòng, import ≤ 50.000 dòng; vượt trần thì import trả 409
   `RESULT_TRUNCATED`. Agent KHÔNG tự gửi `allow_truncated` (LLM không được tự cấp lời đồng ý): người
   dùng muốn lấy phần đầu thì truy vấn được thêm `LIMIT 50000` (thấy rõ trong bản xem trước); API
   cho người dùng (giao diện) vẫn có `allow_truncated`. Mỗi preview gắn sẵn một
   `dataset_id`: gửi lại, hay tiến trình chết giữa chừng rồi thử lại, đều trả đúng dataset cũ;
   khoá nhập có hạn (10 phút). Ghi metadata báo lỗi thì tra lại theo `_id` trước khi xoá file.
   Kiểu dữ liệu giữ đúng: số nguyên có NULL dùng Int64, DECIMAL đổi sang số thực có ghi chú,
   cột trộn kiểu / nhị phân / lồng bị báo rõ. Preview hết hạn sau 15 phút hoặc khi kết nối đổi.
   Kết quả tối đa 200 cột, tên cột ≤ 128 ký tự (mô tả bảng thì bỏ cột vượt trần và báo
   `omitted_columns`). Phần đưa vào context LLM còn bị rút gọn thêm: 20 dòng, ô ≤ 200 ký tự, lồng
   ≤ 3 tầng / 10 phần tử, tổng dòng ≤ 12.000 ký tự, danh sách cột / bảng ≤ 6.000 ký tự; tên cột
   không bao giờ bị cắt hay đổi - cột không vừa thì ẩn và đếm.

Cấu hình backend (`src/backend/.env`): `DB_CONNECTION_ENCRYPTION_KEY`, `DB_SOURCE_FILES_DIR`,
`DB_SOURCE_MONGO_ALLOWED_HOSTS` (trống = tắt MongoDB), `DB_SOURCE_SQL_ALLOWED_HOSTS` (trống = tắt
PostgreSQL / MySQL; vd `pg.lab.local,mysql.lab.local:3307`), `DB_SOURCE_QUERY_TIMEOUT_SECONDS`,
`DB_SOURCE_WORKER_MEMORY_MB`. Tài khoản database **phải chỉ có quyền SELECT** trên đúng các bảng
muốn chia sẻ - bộ kiểm cú pháp không thay được quyền của database; view được cấp quyền chạy với
quyền của chủ view, nên chỉ cấp view mà bạn muốn agent đọc.

Test với PostgreSQL 16 / MySQL 8.4 thật (dữ liệu Glass thật, user chỉ-đọc, user có quyền ghi để
kiểm transaction chỉ-đọc, bảng canary không cấp quyền, server cố ý để chế độ chuỗi bất lợi):

```bash
docker compose -f src/backend/tests/sql_sources/docker-compose.yml up -d --wait
docker run --rm --network host -v $PWD:/repo -w /repo/src/backend/tests hautoml-backend-test:local \
    python -m pytest integration/test_sql_server_sources.py   # HAUTOML_REQUIRE_SQL_SERVERS=1: bắt buộc có server
docker compose -f src/backend/tests/sql_sources/docker-compose.yml down -v
```

## HTTP API (`router.py`, gắn vào backend dưới `/api/v1`)

| Endpoint | Dùng cho |
|---|---|
| `GET /api/v1/agent/health` | HTTP 200 khi server đang chạy; `llm_ready` cho biết cấu hình LLM đã đủ. Thiếu cấu hình trả `status: degraded` + `configuration_error`, không làm hỏng upload. Không gọi LLM để kiểm tra key/quota |
| `POST /api/v1/agent/chat` | Một lượt chat, trả JSON `{reply, agents, tools, watching, ...}` |
| `POST /api/v1/agent/chat/stream` | Như trên nhưng SSE: `session` (`session_id`, `start_seq`), các sự kiện tiến độ (`agent_start`, `tool_call`, `config_checked`, `job_started`...), rồi `reply` hoặc `error`. Body nhận thêm `after` (seq cuối frontend đã nhận - phát lại sự kiện bị lỡ) và `turn_id` (server gắn lại vào `turn_start` / `turn_done` (kèm `reply`) / `turn_failed`, để luồng đứt giữa chừng vẫn nhận được kết quả qua `/api/v1/agent/events`). Im lặng lâu thì gửi `: ping` |
| `POST /api/v1/agent/events` | SSE sự kiện nền, mở đầu bằng `hello` (`last_seq` hiện tại) (`job_watch`, `job_status`, `job_done`, `job_failed`, `job_watch_timeout`, `job_watch_warning` / `job_watch_resumed`, `auto_activate_changed`, `turn_done` / `turn_failed`). Đóng sau ~55 giây bằng `reconnect`; frontend mở lại kèm token mới. `hello` / `reconnect` kèm `watching`, `auto_activate` và `auto_activate_constraints` (job -> điều kiện sẽ kiểm trước khi tự kích hoạt; rỗng = bất kể điểm), `job_watch` / `job_status` / `auto_activate_changed` cũng mang `auto_activate_constraints` |
| `POST /api/v1/agent/auto-activate` | Bật/tắt TỰ kích hoạt model khi một job đang chạy xong (`job_id`, `enabled`) - nút "Huỷ tự kích hoạt" trên thẻ job. Operation Agent có tool `set_auto_activate` cùng tác dụng khi người dùng đổi ý qua chat (bật kèm `constraints` = điều kiện người dùng nêu, được kiểm lúc job xong; phần trăm đổi sang tỉ lệ 0-1; điều kiện không kiểm được thì không bật và huỷ lời hứa đang bật; kết quả - kể cả khi lỗi - trả `checked_constraints`) |
| `POST /api/v1/agent/upload` | Tải dataset từ trang /agent (trang 4 của sơ đồ) |
| `POST /api/v1/agent/confirm` | Người dùng bấm Xác nhận / Từ chối trên thẻ hành động: `action_id`, `token` (mã một lần, chỉ có trong sự kiện `action_pending`), `decision`, `auto_activate` (thẻ huấn luyện). Kiểm chủ phiên, mã, hạn, trạng thái rồi mới thực thi; agent đang trả lời thì 409 |
| `POST /api/v1/agent/cancel` | Nút Dừng: lượt đang chạy (hoặc đang xếp hàng) dừng trước lời gọi LLM kế tiếp, kết thúc bằng `turn_done` "Đã dừng theo yêu cầu" (`turn_cancelled`) |
| `POST /api/v1/agent/reset` | Xoá lịch sử, giữ đăng nhập và job đang theo dõi; thẻ xác nhận đang chờ hết hiệu lực |
| `POST /api/v1/agent/token` | Frontend gửi access token mới ngay khi NextAuth làm mới, kể cả giữa một lượt chat |
| `GET /api/v1/agent/sessions` | Lịch sử: danh sách phiên của người dùng, mới dùng nhất trước. `limit` 1..100 (mặc định 30), `before` = `next_before` của trang trước; trả `{items, next_before}` (`next_before` null khi hết) |
| `GET /api/v1/agent/sessions/{session_id}` | Siêu dữ liệu một phiên: `title`, `preview`, `created_at`, `updated_at`, `turn_count`, `active` |
| `GET /api/v1/agent/sessions/{session_id}/events` | Nhật ký hiển thị để dựng lại cuộc trò chuyện. `after` (seq cuối đã có, mặc định 0), `limit` 1..1000 (mặc định 500); trả `{events, last_seq, has_more}` - lặp với `after=last_seq` tới khi `has_more` là false. Phiên đang trong RAM được ghi nốt nhật ký trước khi đọc (câu vừa gửi có ngay) |
| `PATCH /api/v1/agent/sessions/{session_id}` | Đổi tên, body `{"title": ...}` dài 1..120 ký tự sau khi bỏ khoảng trắng hai đầu; từ đó không tự đặt lại tên |
| `DELETE /api/v1/agent/sessions/{session_id}` | Xoá phiên và nhật ký; 409 `session_busy` nếu đang có lượt chạy. Job đang chạy không bị huỷ, dataset / job / model không bị xoá |

Các endpoint lịch sử xác thực bằng header `Authorization: Bearer <access_token>`, chỉ đọc thì không nạp phiên vào RAM. Mọi endpoint nhận `session_id` (kể cả `/chat`, `/chat/stream`, `/upload`) đều chỉ tạo phiên mới khi bỏ trống `session_id`; truyền `session_id` không tồn tại hoặc của người khác đều trả 404 `session_not_found` (không lộ phiên có tồn tại, cần deploy backend + frontend cùng nhau). Không lưu phiên (`AGENT_SESSION_STORE=memory`) hoặc MongoDB không phản hồi thì các endpoint lịch sử trả 503 `history_unavailable`.

SSE dùng POST thay vì `EventSource` để token nằm trong body, không lên URL.
`/api/v1/agent/events` đóng định kỳ có chủ đích: token người dùng chỉ sống 15 phút
(`ACCESS_EXPIRE`) trong khi job chạy hàng giờ - mỗi lần frontend mở lại, token
mới được gán vào client mà watcher đang dùng. Nhưng kênh này chỉ mở khi có job
được theo dõi, nên token mới còn đi qua `/api/v1/agent/token`: thiếu nó, một lượt chat
dài qua lúc token hết hạn sẽ nhận 401 giữa lượt.

Mọi lượt chat chạy trong thread (`asyncio.to_thread`), không chạy thẳng trong
event loop - một lượt gọi LLM hàng chục lần, chạy trong loop là mọi request
khác (kể cả SSE) đứng chờ.

### Hạn mức và chốt an toàn

| Chốt | Giá trị |
|---|---|
| Body JSON (mọi endpoint trừ upload), chặn TRƯỚC khi parse và kiểm token | 256 KB; `message` ≤ 20.000 ký tự |
| Phiên / người dùng; lượt đang chạy hoặc chờ / người dùng | 8 phiên (vượt thì dọn phiên rảnh cũ nhất của CHÍNH người đó, không dọn được thì 429); 2 lượt (429) |
| Toàn server | 200 phiên, lượt chờ ≤ 4 × số worker (503). Không bao giờ dọn phiên đang theo dõi job của người khác để nhường chỗ |
| Upload | 8 upload xử lý cùng lúc (503), pool riêng 4 thread gọi backend; .xlsx giải nén ≤ 300 MB / 10.000 thành phần (chặn zip bomb, backend kiểm lại) |
| ID do LLM truyền vào URL (dataset / kết nối / job) | chỉ `[A-Za-z0-9_-]{1,64}`, escape - không thoát sang endpoint khác bằng `../` |
| Hành động thật cần người dùng BẤM XÁC NHẬN | huấn luyện, bật / tắt model, bật (hay nới điều kiện) tự kích hoạt - xem dưới. Cột mục tiêu khi có nhiều ứng viên vẫn phải do người dùng nói ra. Dữ liệu (tên cột, ô, lỗi job) chỉ là dữ liệu - ngữ cảnh của sub-agent nằm ở tin user, không ở system prompt |
| Context LLM | mỗi kết quả tool ≤ 40.000 ký tự; ô dữ liệu ≤ 200 ký tự; ≤ 8 tool / bước; lượt cũ ≤ 30, mỗi tin cũ ≤ 2.000 ký tự; sự kiện job ≤ 8.000 ký tự; provider không trả `usage` thì ước lượng token để trần lượt vẫn có hiệu lực |

**Xác nhận có cấu trúc (thay cho chốt ý định bằng regex từ khoá).** `start_training`,
`activate_model` và `set_auto_activate(enabled=true)` không làm gì trên backend: code kiểm mọi điều kiện rồi tạo
một `PendingAction` (`engine/actions.py`) và phát `action_pending` - frontend hiện thẻ dựng từ `summary` do CODE
viết (dataset, target, metric, job, điểm, điều kiện...), không phải chữ LLM. Hành động chỉ chạy khi người dùng
bấm Xác nhận (`POST /api/v1/agent/confirm`) kèm `token` của thẻ; token chỉ đi ra frontend qua SSE, không bao giờ nằm
trong kết quả tool, nên LLM - kể cả khi bị dữ liệu điều khiển - không tự xác nhận được. Thẻ dùng một lần, có hạn
(`AGENT_ACTION_TTL_SECONDS`), đề nghị mới cùng việc thay thẻ cũ, và lúc thực thi team kiểm lại điều kiện (config
đã chạy chưa, job còn của người dùng không...). Thẻ huấn luyện có nút riêng "huấn luyện + tự kích hoạt" khi yêu
cầu có ý kích hoạt (mặc định KHÔNG tự kích hoạt); cấu hình giống hệt job đã chạy thì thẻ ghi rõ "chạy lại". Hướng
an toàn vẫn làm ngay: huỷ tự kích hoạt, siết điều kiện của lời hứa đang chờ. `engine/chat.py` hỏi xác nhận ngay trong
terminal; `cli.py` (một lượt) không thực thi thẻ nào.

**Tự kích hoạt và nguồn điểm.** Khi job xong, watcher đọc `select_best.output.score_source` trong
pipeline (`GET /inference/jobs/{id}`): `holdout` (dataset > 10.000 dòng có tập kiểm tra riêng), `cv` (điểm
cross-validation trên chính dữ liệu dùng để chọn model - lạc quan), hoặc không rõ. Lời hứa CÓ điều kiện chỉ tự kích
hoạt khi các điều kiện đạt trên điểm `holdout`; đạt theo điểm `cv` / không rõ thì không tự kích hoạt mà hiện thẻ
xác nhận kích hoạt (kèm cảnh báo) cho người dùng quyết. Lời hứa không điều kiện ("train xong kích hoạt luôn") không
phụ thuộc nguồn điểm. Sự kiện job xong và `get_job_info` luôn kèm `score_source` / `score_note`.

**Hạn lượt và nút Dừng.** Mỗi lượt có hạn `AGENT_TURN_DEADLINE_SECONDS`; mỗi lần gọi LLM bị kẹp theo
thời gian còn lại, thử lại lỗi tạm thời trong hạn đó. `POST /api/v1/agent/cancel` dừng lượt ở ranh giới bước kế tiếp.

**Watcher.** Lần hỏi thường chỉ đọc pipeline của job (`GET /inference/jobs/{id}`, một
request); danh sách job đầy đủ chỉ đọc lúc đầu, khi pipeline báo kết thúc / không đọc được, và mỗi
`FULL_CHECK_EVERY` lần (huỷ job không cập nhật `pipeline.status`, chỉ bản ghi job). Endpoint pipeline cho admin
đọc job của người khác nên chỉ gọi cho job đã được xác nhận là của người dùng. Hạn theo dõi tính từ lúc job rời
trạng thái `queued`, trong trần tuyệt đối 26 giờ.

**Giới hạn đã biết:** phiên, job đang theo dõi và lời hứa "train xong tự kích hoạt"
chỉ nằm trong RAM của tiến trình backend. Backend khởi động lại thì mất - job vẫn chạy trên
backend nhưng không ai tự kích hoạt; trang `/agent` báo "phiên mới" khi tải lại. Lưu
bền các trạng thái này (vào MongoDB) là việc riêng chưa làm.

## Kiểm tra hồi quy

Bộ test agent nằm trong bộ test của backend (`tests/unit/modules/agent/`), không gọi
LLM thật và không tạo job train:

```bash
cd src/backend
python -m pip install -r requirements.txt -r tests/requirements.txt
python -m pytest tests/unit/modules/agent -c tests/pytest.ini
```

Các ca kiểm tra gồm đăng ký tool/skill, Manager uỷ thác cho Data Agent, payload
API v1, quyền sở hữu job, chặn target không hợp lệ (kể cả khi không có target
nào hợp lệ), chặn target lọt vào feature, lưu câu trả lời khi hết số bước và
HTTP health/auth. Kiểm tra trọn luồng train/predict vẫn cần backend, consumer,
storage và tài khoản thật.

## Khác biệt của backend v1 mà agent phải xử lý

| Backend v1 | Agent xử lý |
|---|---|
| Dataset chỉ có `dataType = "table"`, không ghi loại bài toán (`get_dataset_info` cũng không có) | `get_dataset_schema` lấy ứng viên target cho cả hai loại; loại bài toán suy từ cột mục tiêu (`tools.infer_problem_type`) hoặc lấy từ lời người dùng |
| Config train dùng `timeout`, không phải `max_time` | Agent vẫn gọi là `max_time`; đổi tên lúc gửi (`tools._backend_training_config`) |
| Không có endpoint metric | Đọc `metric_list` trong yml, dự phòng bằng `tools.DEFAULT_METRICS` |
| `GET /inference/jobs/{id}` trả **pipeline JSON** (trạng thái từng bước, trial, `score_source`), KHÔNG phải bản ghi job (không có `best_score`, `activate`, chủ job); admin đọc được job của mọi người; huỷ job không cập nhật `pipeline.status` | Bản ghi job vẫn tìm trong danh sách job của người dùng; pipeline chỉ dùng cho job đã xác nhận là của người dùng - poll nhẹ của watcher và `score_source` |
| Tài khoản admin nhận job của mọi người ở `GET /inference/jobs` | `tools._own_jobs` lọc theo `user.id` |
| Mọi response bọc trong `{success, data, meta}` | `api_client` tự bóc và tự lật trang |

## Lỗi thường gặp

| Triệu chứng | Nguyên nhân & cách xử lý |
|---|---|
| `RuntimeError: Chưa có API key cho provider 'openrouter'` | `.env` có key của provider khác nhưng thiếu `LLM_PROVIDER`. Mặc định là `openrouter`. |
| `error: externally-managed-environment` khi `pip install` | Debian/Ubuntu chặn pip vào system Python (PEP 668). Dùng venv: `python3 -m venv .venv && source .venv/bin/activate`. |
| `command not found: python` | Hệ thống chỉ có `python3`. Activate venv thì `python` mới tồn tại. |
| `400 ... missing a thought_signature in functionCall parts` | Gemini gắn `thought_signature` vào từng tool call và bắt buộc nhận lại ở lượt sau. `_assistant_message()` đã copy `model_extra` để giữ field này - đừng rebuild tool call mà bỏ nó đi. |
| `503 UNAVAILABLE / high demand` | Model quá tải, lỗi tạm thời. Client đã đặt `max_retries=5`; nếu vẫn lỗi thì đợi hoặc đổi model. |
| Model trả về `content=None` | Model có thinking (như `gemini-3.8-flash`) tiêu hết `max_tokens` vào suy luận nội bộ. Đừng đặt `max_tokens` thấp - code hiện không set nên dùng mặc định của provider. |
| Ollama trả lời lạc đề, quên tool, quên câu hỏi đầu; log có `Ollama dùng hết context` | Context bị cắt: `OLLAMA_NUM_CTX` nhỏ hơn prompt của agent. Tăng `OLLAMA_NUM_CTX` (không quá `context_length` của model) hoặc hạ `AGENT_HISTORY_TOKEN_BUDGET`. |
| Ollama: `OllamaResponseError ... thiếu 'message'` | `OLLAMA_BASE_URL` trỏ vào trang khác (vd trang đăng nhập của proxy), không phải server Ollama. |
| Ollama: `404 model '...' not found` | `LLM_MODEL` không khớp tên trên server - xem `GET <OLLAMA_BASE_URL>/api/tags`. |
| Azure: `DeploymentNotFound` | `LLM_MODEL`/`AZURE_OPENAI_DEPLOYMENT` phải là **tên deployment**, không phải tên model (`gpt-4o`). Xem đúng tên trong Azure portal. |
| Azure: lỗi liên quan `api-version` hoặc model không được hỗ trợ | Model mới cần `api-version` mới hơn mặc định `2024-10-21`. Đặt `AZURE_OPENAI_API_VERSION`. |

## Theo dõi chi phí

### Đếm token - luôn bật, không cần cài gì

Mỗi lượt chạy in ra tổng token của **toàn bộ** lượt, không phải của lời gọi cuối:

```
[cost] 3 lượt gọi LLM | prompt 5545 + completion 192 + thinking 219 = 5956 token
```

Ba điều đọc được từ dòng này:

- **Một lượt agent = nhiều lời gọi LLM.** Mỗi vòng lặp một lần, nên nhìn con số
  của lời gọi cuối là sai hoàn toàn.
- **`prompt` thường áp đảo.** 5545 so với 192 completion, vì 12 schema tool +
  system prompt + toàn bộ lịch sử được gửi lại *mỗi vòng*. Muốn giảm tiền thì
  giảm số tool hoặc rút gọn schema, chứ không phải rút gọn câu trả lời.
- **`thinking` được tách riêng.** Model có thinking (như `gemini-3.8-flash`)
  có `total > prompt + completion`. Phần chênh là token suy luận nội bộ, và nó
  **vẫn bị tính tiền**.

### Langfuse - biểu đồ chi phí, tuỳ chọn

```bash
pip install langfuse
```

Thêm vào `src/backend/.env` (lấy key miễn phí ở [cloud.langfuse.com](https://cloud.langfuse.com)
→ Project Settings → API Keys):

```dotenv
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_HOST=https://cloud.langfuse.com
```

Có đủ **cả hai** key thì tự bật, thiếu thì agent chạy như cũ và không cần cài
`langfuse`. Khi bật, mỗi lượt in thêm link trace:

```
[cost] Langfuse: https://cloud.langfuse.com/project/.../traces/...
```

Toàn bộ lời gọi LLM của một lượt được gộp vào **một trace** qua
`start_as_current_observation`, nếu không thì mỗi lời gọi thành một trace rời và
không thấy được tổng chi phí của cả lượt.

**Cảnh báo về giá tiền.** Langfuse tính tiền bằng cách tra bảng giá theo tên
model. Các model mới hoặc slug lạ (`gemini-3.8-flash`, slug OpenRouter dạng
`anthropic/...`) có thể **không có trong bảng giá** → trace vẫn ghi token đầy đủ
nhưng cột cost hiện 0. Khi đó vào Langfuse → Settings → Models để tự khai giá
cho model đó. Token thì luôn chính xác vì lấy trực tiếp từ response.

**Chi tiết cần biết:** `langfuse.openai` không trả về class con - nó
monkey-patch `chat.completions.create` của thư viện openai ngay lúc import. Nên
`type(client)` vẫn là `openai.OpenAI`; đừng dùng tên class để kiểm tra tracing
có bật. Cũng vì thế `build_client()` import có điều kiện: không cấu hình
Langfuse thì không patch gì cả.

## `get_dataset_schema` - hai cái bẫy

Tool này gộp bốn lời gọi vì không có endpoint nào trả đủ một mình:
`/datasets/{id}` cho metadata, `/datasets/{id}/data` cho preview, và
`/datasets/{id}/features` hai lần (classification, regression) cho danh sách cột.
Không gọi lần thứ ba cho time_series: backend chọn target time_series theo đúng
luật của regression, nên ứng viên được suy từ regression trừ cột thời gian.

**Bẫy 1 - `features` không phải danh sách đặc trưng.** `/datasets/{id}/features` trả
`{tên_cột: bool}` với key là *tất cả* cột, còn value là "cột này làm **biến mục
tiêu** được không". Với `glass.csv` + classification, kết quả là
`{"RI": false, ..., "Type": true}` - nghĩa là chỉ `Type` làm target được, chứ
KHÔNG phải `RI` vô dụng. Đọc sai chỗ này là loại bỏ hết đặc trưng đầu vào. Vì
thế output của tool có trường `note` nói rõ điều đó cho LLM.

**Bẫy 2 - đừng đổ cả preview vào context.** `/datasets/{id}/data` trả 50 dòng. Dataset
rộng vài trăm cột thì 50 dòng là quá nhiều token. Tool chỉ trả `sample_rows`
(mặc định 3 dòng) cộng thống kê từng cột (kiểu, số giá trị khác nhau, số giá trị
thiếu, 5 giá trị mẫu) - đủ để LLM chọn `target`/`list_feature` mà không phình
context. Thống kê tính trên 50 dòng preview, không phải toàn bộ dataset.

## Mở rộng

Thêm tool cho một agent:

1. Thêm method vào `HAutoMLClient` (`clients/api_client.py`).
2. Thêm hàm bọc vào `engine/tools.py` - trả dict, không raise.
3. Khai schema bằng `_tool(...)` trong `TOOL_SCHEMAS` và một dòng vào `_DISPATCH`
   (`engine/agent_openai.py`). Tool cần trạng thái phiên thì viết method trong
   `team.AgentTeam` và thêm tên vào `SESSION_TOOLS`.
4. Thêm tên tool vào `tools:` trong SKILL.md của **đúng agent** dùng nó. Không
   khai ở đâu thì validator báo mồ côi:

```bash
cd src/backend
python -c "from src.modules.agent.engine import skills, agent_openai; print(skills.validate(skills.load_skills(), agent_openai.known_tools()))"
```

Thêm một sub-agent: tạo `skills/<tên>/SKILL.md`, thêm tên vào `SUBAGENTS`
(`engine/prompts.py`), thêm tool `ask_<tên>` cho Manager và method tương ứng trong
`AgentTeam`.

## Chi phí

Một lượt huấn luyện trọn luồng gọi LLM khoảng **15 lần** (Manager 5, Prompt 1,
Data 2, Model 3-4, Operation 2-3) thay vì ~5 lần như khi mọi skill nằm chung một
vòng lặp. Đổi lại, mỗi lời gọi gửi đi ít chữ hơn: mỗi agent chỉ mang SKILL.md và
schema tool của chính nó (2.5-3.8 nghìn ký tự prompt), Prompt Agent không gửi
schema tool nào. Câu hỏi tra cứu đơn giản đi Manager → một sub-agent → Manager,
khoảng 4 lời gọi. Số đo thật in ở dòng `[cost]` sau mỗi lượt.
