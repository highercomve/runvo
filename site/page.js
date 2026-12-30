// The small run at the top. Without this script it stands still at the approval.
const run = document.querySelector(".run");
const [badge, says, yes, no, again] = ["badge", "says", "yes", "no", "again"].map((id) => document.getElementById(id));
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const wait = (ms) => new Promise((done) => setTimeout(done, still ? 0 : ms));
const step = (name, is) => {
  run.querySelector(`[data-step="${name}"]`).dataset.is = is;
};
function tell(state, label, text) {
  run.dataset.state = state;
  badge.textContent = label;
  says.textContent = text;
}
function show(...buttons) {
  for (const one of [yes, no, again]) one.hidden = !buttons.includes(one);
}
async function play() {
  show();
  for (const name of ["build", "review", "tests", "ok", "release"]) step(name, "");
  tell("running", "Running", "Claude looks for the reason why the form loses the password.");
  step("build", "busy");
  await wait(2400);
  step("build", "done");
  step("review", "busy");
  step("tests", "busy");
  tell("running", "Running", "Codex reads the change while the tests run.");
  await wait(1700);
  step("tests", "done");
  await wait(1100);
  step("review", "done");
  step("ok", "asks");
  tell("waiting", "Waiting for you", "All 214 tests passed. Release this?");
  show(yes, no);
}
yes.addEventListener("click", async () => {
  show();
  step("ok", "done");
  step("release", "busy");
  tell("running", "Running", "Approved by you. Releasing.");
  await wait(1500);
  step("release", "done");
  tell("done", "Done", "Released. That was your whole part of it.");
  show(again);
  again.focus({ preventScroll: true });
});
no.addEventListener("click", () => {
  step("ok", "no");
  tell("stopped", "Rejected", "Nothing was released. The work is kept for the next try.");
  show(again);
  again.focus({ preventScroll: true });
});
again.addEventListener("click", play);
if (!still) play();

const copy = document.getElementById("copy");
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(document.getElementById("commands").textContent);
    copy.textContent = "Copied";
  } catch {
    copy.textContent = "Select the text to copy it";
  }
  setTimeout(() => (copy.textContent = "Copy"), 2000);
});
