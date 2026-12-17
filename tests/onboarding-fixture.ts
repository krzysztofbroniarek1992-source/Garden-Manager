import { planningNavigationData } from "./planning-navigation-fixture";
import { GardenStore } from "../src/data/store";
import { validateData } from "../src/data/repository";
import { defaultAvailability, expectedAvailability } from "../src/availability/model";
import { newWorkTemplate } from "../src/checklists/model";
import { newNote, newTodo } from "../src/desk/model";
import { defaultOptions, reviewRows, rulesKey, type BankRow } from "../src/expenses/model";
import { newShoppingItem } from "../src/shopping/model";
import { buildReportSnapshot, defaultReportOptions, reportSourceSignature } from "../src/reports/model";
import { nextReportIdentity } from "../src/reports/commands";
import { sha256 } from "../src/photos/images";

const onboardingRow: BankRow = {
  line: 2, date: "2027-06-17", signedCents: -12345, counterparty: "Synthetic vendor",
  description: "Synthetic compost", transactionId: "test-tx-1", occurrence: 1,
};
export const onboardingRows = [{ line: 2, row: onboardingRow, error: "" }];
export const statementKey = "a".repeat(64);

/** Real v12 commands before journal activation. No network or native secrets. */
export async function onboardingData() {
  let data = planningNavigationData();
  let now = Date.parse("2027-06-20T12:00:00Z");
  const s = new GardenStore({
    load: () => data,
    save: next => { validateData(next); data = next; },
  }, () => now);
  const scope = { jobId: "job-1", zoneId: "zone-navigation" };
  s.saveCatalogMaterial({ id: "bark", name: "Kora", category: "Podłoża", unit: "l",
    purchaseUnitPrice: 2, packageName: "worek", packageQuantity: 50, notes: "" }, null);
  s.saveTaskSchedule({ ...data.taskSchedules[0], id: "care", revision: 0, startDate: "2027-04-01", endDate: null,
    care: { season: null, material: "Nawóz testowy" } });
  s.completeCareOccurrence("care", "2027-04-01", 1, "2027-04-02", null);
  const days = ["2027-07-14"];
  s.changeAvailability(days, { ...defaultAvailability(), kind: "unavailable", reason: "holiday" },
    expectedAvailability(data, days));
  s.saveWorkTemplate({ ...newWorkTemplate(), id: "custom", name: "Kontrola",
    items: [{ id: "leaves", title: "Obejrzeć liście" }] });
  const plan = s.applyWorkTemplate("custom", { kind: "plan", gardenId: "garden-1", zoneId: scope.zoneId });
  s.applyGardenPlan(plan, scope.jobId);
  const discarded = s.createBlankChecklist({ kind: "visit", jobId: "job-2" }, "Szkic");
  s.deleteChecklist(discarded, 1);
  s.saveNote({ ...newNote(data, scope, "2027-06-30"), id: "observation", title: "Kontrola", body: "Liście" });
  s.saveTodo({ ...newTodo(data, scope, "2027-06-25"), id: "buy", title: "Zamówić korę" });
  s.saveTodo({ ...newTodo(data), id: "removed", title: "Szkic" });
  s.deleteDeskRecord("todo", "removed", 1);
  s.saveVisitDetails(scope.jobId, { zoneId: scope.zoneId, publicWork: "Pielęgnacja", clientRemarks: "" }, 0);
  s.startTimer(scope.jobId);
  now += 3601000;
  s.completeJob(scope.jobId);
  s.approveSettlement(scope.jobId, 17501, "manual");
  s.savePayment({ id: "deposit", jobId: scope.jobId, amountCents: 3201, method: "cash",
    receivedDate: "2027-06-20", note: "" }, null);
  const version = { revision: 1, createdAt: 0, updatedAt: 0 };
  s.saveExpenseCategory({ ...version, id: "soil", name: "Podłoża test", archived: false }, null);
  s.saveExpenseRule({ ...version, id: "rule", name: "Kompost", field: "description",
    pattern: "compost", categoryId: "soil", action: "category", enabled: true, priority: 12 }, null);
  s.saveExpense({ ...version, id: "manual", date: "2027-06-17", amountCents: 7301,
    direction: "outgoing", counterparty: "Synthetic", description: "Kora", categoryId: "soil",
    source: "manual", origin: null, status: "approved", note: "", history: [] }, null);
  s.saveShoppingItem({ ...newShoppingItem("Kora"), id: "purchase", jobId: scope.jobId }, null);
  s.shoppingAction("purchase", 1, "purchased");
  s.linkShoppingExpense("purchase", 2, "manual", 1);
  const archived = { ...version, id: "supplies", name: "Dawne zakupy", archived: false };
  s.saveExpenseCategory(archived, null);
  const old = data.expenses.find(item => item.id === "manual")!;
  s.saveExpense({ ...old, categoryId: archived.id }, old);
  const category = data.expenseCategories.find(item => item.id === archived.id)!;
  s.saveExpenseCategory({ ...category, archived: true }, category);
  const options = defaultOptions();
  options.mapping = { ...options.mapping, date: 0, amount: 1, counterparty: 2, description: 3, transactionId: 4 };
  s.saveExpenseProfile({ ...version, id: "bank", name: "Synthetic", archived: false, options,
    headers: ["date", "amount", "party", "description", "id"] }, null);
  s.importExpenses({ id: "statement", profile: data.expenseProfiles[0], rulesKey: rulesKey(data),
    statementKey, fileHash: "b".repeat(64), requestKey: "c".repeat(64), filename: "synthetic.csv",
    rows: reviewRows(data, "bank", statementKey, onboardingRows).map(row => ({ ...row, selected: true, status: "approved" as const })) });
  const optionsPDF = { ...defaultReportOptions(), showFinance: true, showChecklists: true };
  const snapshot = buildReportSnapshot(data, scope.jobId, optionsPDF);
  s.saveVisitReport(scope.jobId, {
    ...nextReportIdentity(data, data.jobs.find(j => j.id === scope.jobId)!, now),
    id: "legacy", generatedAt: now, rendererVersion: 1, options: optionsPDF, snapshot,
    fingerprint: await sha256(new Blob([JSON.stringify(snapshot)])),
  }, reportSourceSignature(data, scope.jobId, optionsPDF));
  s.setRate(189);
  validateData(data);
  return data;
}
