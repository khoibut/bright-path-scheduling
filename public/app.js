async function apiCall(url, method, body) {
  const errEl = document.getElementById("action-error");
  errEl.style.display = "none";
  try {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent = data.message || "Could not complete action.";
      errEl.style.display = "block";
      return;
    }
    window.location.reload();
  } catch (e) {
    errEl.textContent = "Connection error: " + e.message;
    errEl.style.display = "block";
  }
}

document.getElementById("book-form")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  apiCall("/api/lessons", "POST", {
    date: f.date.value,
    start_time: f.start_time.value,
    duration_min: Number(f.duration_min.value),
    student: f.student.value,
    tutor_id: f.tutor_id.value,
    room: f.room.value,
    is_exam_pair: f.is_exam_pair.checked,
    note: f.note.value,
  });
});

const moveDialog = document.getElementById("move-dialog");
const moveForm = document.getElementById("move-form");

document.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const { action, id, student, date, time, duration, tutor, room } = btn.dataset;
  if (action === "cancel") {
    const reason = window.prompt(
      "Reason for cancelling " + student + "'s lesson (optional):",
      "family cancelled"
    );
    if (reason === null) return;
    apiCall("/api/lessons/" + id + "/cancel", "POST", { reason });
  } else if (action === "no-show") {
    if (
      !window.confirm(
        "Mark " + student + " as no-show? The room and tutor slot will stay held."
      )
    ) {
      return;
    }
    apiCall("/api/lessons/" + id + "/no-show", "POST", {});
  } else if (action === "move" && moveDialog && moveForm) {
    moveForm.lesson_id.value = id;
    document.getElementById("move-student-label").textContent = student;
    moveForm.date.value = date;
    moveForm.start_time.value = time;
    moveForm.duration_min.value = duration;
    moveForm.tutor_id.value = tutor;
    moveForm.room.value = room;
    moveDialog.showModal();
  }
});

moveForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  const id = f.lesson_id.value;
  moveDialog.close();
  apiCall("/api/lessons/" + id, "PATCH", {
    date: f.date.value,
    start_time: f.start_time.value,
    duration_min: Number(f.duration_min.value),
    tutor_id: f.tutor_id.value,
    room: f.room.value,
  });
});

document.getElementById("move-cancel-btn")?.addEventListener("click", () => {
  moveDialog?.close();
});
