import type { PiWebPlugin, PluginActivationContext, PluginSessionCommandOutcome, WorkspacePanelContext } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { backgroundRunCountOf, backgroundRunNote } from "./backgroundRunNote.js";
import { noticeLabel, taskNotices } from "./taskNotice.js";
import { backgroundListModel, localClockTime, STOP_NOTE_LINE, stopNote, type ListControls, type NoteLine, type StopOutcome, type TaskRow } from "./backgroundTaskRows.js";
import { outputFrom, TaskOutputReads, TasksReader, tasksAt, type TaskScope, type TasksView } from "./tasksRead.js";
import { OUTPUT_CHANNEL, outputAnswer, overRecords, PublishedTasks, sessionBusOf, STOP_CHANNEL, stopOutcome, type SessionBus } from "./sessionBus.js";
import { defineTaskDetailElements, OUTPUT_TAIL_BYTES, taskDetailBody, WHOLE_LOG_BYTES, wholeLogContent, type RowUi } from "./taskDetail.js";

/** The selected session's working directory and transcript; a session with no transcript yet has no scope. */
function scopeOf(panel: WorkspacePanelContext): TaskScope | undefined {
  const selected = panel.state?.selectedSession;
  const cwd = selected?.cwd;
  const sessionFile = selected?.path;
  if (cwd === undefined || cwd === "" || sessionFile === undefined || sessionFile === "") return undefined;
  return { cwd, sessionFile };
}

/** The facts that move when the session's tasks do: read again when one changes. */
function readKeyOf(panel: WorkspacePanelContext): string {
  const status = panel.state?.status;
  return `${String(status?.backgroundRunCount ?? 0)}:${String(status?.isStreaming === true)}`;
}

/** A session that has no transcript yet can own no task on disk. */
const NO_TRANSCRIPT: TasksView = { tasks: [], read: "read", readAt: 0 };

/** How often a running row's elapsed time moves while the panel is on screen. */
const ELAPSED_TICK_MS = 1_000;

/** Said on a running row where this PI WEB cannot run the extension's stop command. */
const STOP_NEEDS_NEWER_HOST: NoteLine = { words: "Stop needs a newer PI WEB on this machine.", tone: "info" };

/** A command whose promise failed was taken or not; only the list can tell. */
const LOST_ANSWER: PluginSessionCommandOutcome = { kind: "unknown", words: "" };

const plugin: PiWebPlugin = {
  apiVersion: 2,
  name: "Background Runs",
  activate: (context: PluginActivationContext) => {
    const { html, svg, ui } = context;
    const callOperation = context.callOperation;
    let requestUpdate: () => void = () => undefined;
    const reader = new TasksReader(
      (scope) => (callOperation === undefined ? Promise.reject(new Error("no operations")) : callOperation("tasks.list", { cwd: scope.cwd, sessionFile: scope.sessionFile })),
      () => { requestUpdate(); },
    );
    context.on?.("session-activity-settled", () => {
      reader.forget();
      requestUpdate();
    });
    const published = new PublishedTasks(() => { requestUpdate(); });
    let publishedSignature: string | undefined;
    const busKeyOf = (panel: WorkspacePanelContext): string => JSON.stringify([panel.machine.id, panel.session?.id]);
    /** The bus to ask about one task: the session's, when its extension published that task. Any other task is the records' and `/kill`'s. */
    const busFor = (panel: WorkspacePanelContext, taskId: string): SessionBus | undefined => {
      const bus = sessionBusOf(panel.session);
      return bus !== undefined && published.viewFor(busKeyOf(panel), bus, Date.now()) !== undefined && published.knows(busKeyOf(panel), taskId) ? bus : undefined;
    };
    /** The panel and the tab's badge both ask, so the read follows the selected session while the panel is closed too. */
    const viewOf = (panel: WorkspacePanelContext): TasksView => {
      requestUpdate = () => { panel.host.requestRender(); };
      const now = Date.now();
      const fromBus = panel.session === undefined ? undefined : published.viewFor(busKeyOf(panel), sessionBusOf(panel.session), now);
      const scope = scopeOf(panel);
      if (scope === undefined) return fromBus ?? NO_TRANSCRIPT;
      /** The reader's key cannot see one task ending as another starts; the extension's word can, and so can its falling silent. */
      const signature = fromBus === undefined ? undefined : published.signature(busKeyOf(panel));
      if (signature !== publishedSignature) reader.forget();
      publishedSignature = signature;
      reader.follow(scope, readKeyOf(panel));
      const records = reader.viewFor(scope.sessionFile);
      return fromBus === undefined ? records : overRecords(fromBus, records, now);
    };

    /**
     * Rows that open (design-b3s3-v2 §4.4). Everything a row holds on this device is keyed by
     * machine, session transcript and task, so another session's rows show closed and never
     * another session's output. A Stop's note outlives the row's closing; a reload forgets it and
     * the list is the truth again.
     */
    const opened = new Set<string>();
    const stops = new Map<string, StopOutcome>();
    const wholeLogsReading = new Set<string>();
    const stopAllsInFlight = new Map<string, number>();
    /** An open running row reads again after a poll's wait, but only once this page is visible again. */
    const pollAfter = (ms: number, due: () => void = () => { requestUpdate(); }): void => {
      setTimeout(() => {
        if (document.visibilityState === "visible") due();
        else document.addEventListener("visibilitychange", due, { once: true });
      }, ms);
    };
    /** One pending tick at a time; the panel's render asks for the next one while it shows a running row. */
    let elapsedTickPending = false;
    const tickElapsed = (): void => {
      if (elapsedTickPending) return;
      elapsedTickPending = true;
      pollAfter(ELAPSED_TICK_MS, () => {
        elapsedTickPending = false;
        requestUpdate();
      });
    };
    const outputs = new TaskOutputReads((pollAgainInMs) => {
      requestUpdate();
      if (pollAgainInMs !== undefined) pollAfter(pollAgainInMs);
    });
    if (ui?.renderOutput !== undefined) defineTaskDetailElements(ui.copyText);

    const rowControls = (panel: WorkspacePanelContext, scope: TaskScope): ListControls => {
      const renderOutput = ui?.renderOutput;
      const renderButton = ui?.renderButton;
      const publishes = sessionBusOf(panel.session) !== undefined && published.viewFor(busKeyOf(panel), sessionBusOf(panel.session), Date.now()) !== undefined;
      if (ui === undefined || renderOutput === undefined || renderButton === undefined || (callOperation === undefined && !publishes)) return {};
      const rowUi: RowUi = { renderOutput, renderButton };
      const machineId = panel.machine.id;
      const sessionKey = JSON.stringify([machineId, scope.sessionFile]);
      const keyOf = (taskId: string): string => JSON.stringify([machineId, scope.sessionFile, taskId]);
      /** A row's tail comes from the extension when it publishes; the whole log is a megabyte, more than the bus carries, and is read from the record's output file. */
      const readOutput = (taskId: string, tailBytes: number): Promise<unknown> => {
        const fromRecords = (): Promise<unknown> => callOperation === undefined
          ? Promise.reject(new Error("no operations"))
          : callOperation("tasks.output", { cwd: scope.cwd, sessionFile: scope.sessionFile, taskId, tailBytes });
        /** A refusal there (a task with no output file, most often) is answered in more words by the records' read. */
        const bus = busFor(panel, taskId);
        return bus !== undefined && tailBytes <= OUTPUT_TAIL_BYTES ? bus.request(OUTPUT_CHANNEL, { id: taskId, tailBytes }).then((answer) => outputAnswer(answer) ?? fromRecords(), fromRecords) : fromRecords();
      };
      const stopPending = (key: string): boolean => stops.has(key) && stops.get(key) === undefined;
      const session = panel.session;
      const runCommand = session?.runCommand;
      /** Through the extension when it published the task, which stops the task it names and says why when it cannot; else the session's `/kill`. */
      const sendStop = (row: TaskRow): Promise<PluginSessionCommandOutcome> | undefined => {
        const bus = busFor(panel, row.id);
        if (bus !== undefined) return bus.request(STOP_CHANNEL, { id: row.id }).then(() => stopOutcome({}), (error: unknown) => stopOutcome({ error }));
        if (session === undefined || runCommand === undefined) return undefined;
        return runCommand({ sessionId: session.id, name: "kill", args: row.id }).catch(() => LOST_ANSWER);
      };
      const stop = !publishes && (session === undefined || runCommand === undefined) ? undefined : (row: TaskRow): Promise<void> => {
        const key = keyOf(row.id);
        stops.set(key, undefined);
        requestUpdate();
        return (sendStop(row) ?? Promise.resolve(LOST_ANSWER))
          .then((outcome) => {
            stops.set(key, outcome);
            reader.forget();
            requestUpdate();
          });
      };
      const openWholeLog = (row: TaskRow, key: string): void => {
        wholeLogsReading.add(key);
        requestUpdate();
        void readOutput(row.id, WHOLE_LOG_BYTES).then(outputFrom, () => undefined).then((output) => {
          wholeLogsReading.delete(key);
          requestUpdate();
          const dialog = ui.showDialog({
            label: `${row.name} log`,
            presentation: "fullscreen",
            content: wholeLogContent(html, rowUi, {
              name: row.name,
              running: row.tone === "running",
              output: output ?? { read: "failed", text: "", totalBytes: 0, truncated: false },
              close: () => { dialog.close(); },
              closeIcon: ui.renderCloseIcon?.(),
            }),
          });
        });
      };
      const noteOf = (row: TaskRow, key: string): NoteLine | undefined => {
        const running = row.tone === "running";
        if (stops.has(key)) {
          const outcome = stops.get(key);
          return STOP_NOTE_LINE[stopNote(outcome, running)](outcome);
        }
        return running && stop === undefined ? STOP_NEEDS_NEWER_HOST : undefined;
      };
      const confirm = ui.confirm;
      return {
        expansion: (row) => {
          const key = keyOf(row.id);
          return {
            expanded: opened.has(key),
            onToggle: () => {
              if (opened.delete(key)) outputs.forget(key);
              else opened.add(key);
              requestUpdate();
            },
            body: () => {
              const running = row.tone === "running";
              outputs.refresh(key, running, Date.now(), () => readOutput(row.id, OUTPUT_TAIL_BYTES));
              return taskDetailBody(html, rowUi, {
                name: row.name,
                running,
                exitCode: row.exitCode,
                explain: row.explain,
                output: outputs.view(key),
                note: noteOf(row, key),
                wholeLog: { busy: wholeLogsReading.has(key), open: () => { if (!wholeLogsReading.has(key)) openWholeLog(row, key); } },
                stop: !running || stop === undefined ? undefined : { busy: stopPending(key), run: () => { if (!stopPending(key)) void stop(row); } },
              });
            },
          };
        },
        ...(stop === undefined || confirm === undefined ? {} : {
          stopAll: (running) => ({
            id: "stop-all",
            label: "Stop all",
            tone: "danger",
            busy: (stopAllsInFlight.get(sessionKey) ?? 0) > 0,
            run: () => {
              const count = running.length;
              void confirm({
                title: `Stop ${String(count)} background ${count === 1 ? "run" : "runs"}?`,
                message: "Each one is stopped now. What they wrote so far stays in their output.",
                confirmLabel: "Stop all",
                tone: "danger",
              }).then((confirmed) => {
                if (!confirmed) return;
                const sends = running.filter((row) => !stopPending(keyOf(row.id)));
                stopAllsInFlight.set(sessionKey, (stopAllsInFlight.get(sessionKey) ?? 0) + sends.length);
                for (const row of sends) {
                  void stop(row).finally(() => {
                    stopAllsInFlight.set(sessionKey, (stopAllsInFlight.get(sessionKey) ?? 1) - 1);
                    requestUpdate();
                  });
                }
                requestUpdate();
              });
            },
          }),
        }),
      };
    };
    return {
    contributions: {
      workspacePanels: [
        {
          id: "workspace.background",
          title: "Background",
          icon: svg`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5V12l3 2"></path></svg>`,
          order: 65,
          visible: (context) => context.state?.selectedSession !== undefined,
          badge: (panel) => {
            const running = viewOf(panel).tasks.filter((task) => task.status === "running").length;
            return running === 0 ? undefined : running;
          },
          render: (panel) => {
            const view = viewOf(panel);
            const scope = scopeOf(panel);
            if (ui?.renderList === undefined) return html`<p class="muted">This list needs a newer PI WEB on this device.</p>`;
            const tasks = tasksAt(view, Date.now());
            if (tasks.some((task) => task.status === "running")) tickElapsed();
            const notice = published.notice(busKeyOf(panel), sessionBusOf(panel.session));
            const list = ui.renderList(backgroundListModel(tasks, view.read, localClockTime, scope === undefined ? {} : rowControls(panel, scope)));
            return notice === undefined ? list : html`<p class="muted" role="status">${notice}</p>${list}`;
          },
        },
      ],
      messageRenderers: [
        {
          id: "message.background-task-notification",
          tag: "background-task-notification",
          render: (view) => {
            const notices = taskNotices(view.payload);
            return html`<strong>${notices.length === 1 ? "Background task" : `${String(notices.length)} background tasks`}</strong>${notices.map((notice) => html`<div>${noticeLabel(notice)}</div>`)}`;
          },
        },
      ],
      activityNotes: [
        {
          id: "activity.background-runs",
          order: 100,
          note: (activity) => backgroundRunNote(backgroundRunCountOf(activity.status)),
        },
      ],
    },
    };
  },
};

export default plugin;
