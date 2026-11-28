# EvalAI Pro

The current application is a Node.js 24 server backed by SQLite with a light-theme workspace for administrators, teachers and students. The historical Next.js and FastAPI code is retained in the repository for reference.

## Local setup

Install Node.js 24, Poppler tools, and Tesseract with the English language pack. The active application uses Node built-ins.

```bash
export EVALAI_DATA_DIR="$PWD/data/evalai"
export EVALAI_ADMIN_USERNAME=admin
export EVALAI_SECURE_COOKIE=0
read -rsp 'Temporary admin password (14+ characters): ' evalai_password
printf '\n'
printf '%s\n' "$evalai_password" | npm run create-admin
unset evalai_password
npm start
```

Open [http://127.0.0.1:5000](http://127.0.0.1:5000). Replace the temporary password and create teacher and student accounts from **Accounts**. Each user must replace their temporary password when signing in. Keep the HTTP cookie override local.

## Grading workflow

1. Enter or select a rubric template. Use one row per criterion, such as `Q1 | 5 | 2 points for the method; 3 for a valid result`. Each upload saves its own rubric snapshot.
2. Upload a PDF, PNG or JPEG up to 8 MB. The server automatically queues the script. The default mode uses local PDF or image extraction, then sends only the extracted text and rubric to OpenAI.
3. For layouts, diagrams and handwritten working, select **Grade the original PDF directly**. The original PDF and rubric go to OpenAI in one grading request without an EvalAI extraction step. Page references supplied by the model need teacher review.
4. Review per-criterion marks, partial-credit explanations, evidence and uncertainty. Correcting the transcript triggers text-based regrading. The teacher may grade manually after reviewing the transcript. The app retains the original automatic draft for comparison.
5. Approve the marks, then publish them to the assigned student. The original document and transcript stay in the teacher workspace.

Set `OPENAI_API_KEY` in the server environment for live automatic scoring. `EVALAI_OPENAI_MODEL` optionally overrides `gpt-4o`. Use institution-approved, de-identified material. To measure examiner agreement, compare first-pass model marks with independent teacher marks on representative scripts before a real rollout.

Run `npm run build` and `npm test`. Integration tests use real SQLite and local PDF extraction, with controlled OpenAI responses to check request structure and grading behavior. Live provider acceptance, empirical grading quality, production hosting, retention and backup restore drills remain separate deployment work.
