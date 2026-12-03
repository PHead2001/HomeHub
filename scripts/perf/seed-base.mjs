// The base household for the harness: the e2e seed (run first by run.mjs) plus more lists,
// items, pantry and pets, and the tablet prerequisites (no legacy email copies, a kid profile).
// Emulator only.
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Emulator only: FIRESTORE_EMULATOR_HOST is not set.');
const app = getApps()[0] || initializeApp({ projectId: 'demo-homehub-e2e' });
const db = getFirestore(app);
const h = db.doc('households/the-foxy-residence-e2e');

await h.update({ ownerEmail: FieldValue.delete(), memberEmails: FieldValue.delete() });
await h.collection("members").doc("kid_E2eKidProfile000000").set({ uid: "kid_E2eKidProfile000000", kind: "identity", role: "child", status: "active", displayName: "Mia Kid", avatarUrl: null, permissions: {}, joinedAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z", createdByUid: "e2e-owner-uid" });


const ts = (d) => Timestamp.fromDate(new Date(d));
await h.collection("shopping-lists").doc("costco-run").set({ name: "Costco Run", description: "Bulk stock-up", icon: "ShoppingCart", type: "Grocery", color: "#3b82f6" });
await h.collection("shopping-lists").doc("birthday-party").set({ name: "Mia's Birthday Party Supplies", description: "Saturday", icon: "Gift", type: "Other", color: "#ec4899" });
const add = async (list, id, name, qty, cat, status = "needed", by = "sam.member@example.test") => h.collection("shopping-lists").doc(list).collection("items").doc(id).set({ name, quantity: qty, category: cat, status, createdAt: ts("2026-11-29T15:00:00Z"), addedByEmail: by });
const wk = [["bananas","Bananas",6,"Produce"],["spinach","Baby spinach",1,"Produce"],["avocados","Avocados",3,"Produce"],["onions","Yellow onions",1,"Produce"],["cheddar","Sharp cheddar cheese",1,"Dairy"],["eggs","Large eggs (dozen)",2,"Dairy"],["butter","Unsalted butter",1,"Dairy"],["bread","Whole wheat sandwich bread",1,"Pantry"],["pasta","Penne pasta",2,"Pantry"],["tomato-sauce","Organic marinara sauce, no added sugar, family size jar",1,"Pantry"],["oil","Olive oil",1,"Pantry"],["tp","Toilet paper",1,"Household"],["dish-soap","Dish soap",1,"Household"],["chicken","Chicken thighs",2,"Other"],["salmon","Salmon fillets",1,"Other"]];
for (const [id,n,q,c] of wk) await add("weekly-groceries", id, n, q, c);
await add("weekly-groceries", "rice-done", "Jasmine rice", 1, "Pantry", "purchased");
await add("weekly-groceries", "yogurt-done", "Greek yogurt", 2, "Dairy", "purchased");
for (const [id,n,q] of [["cups","Paper cups",50],["plates","Plates",30],["balloons","Balloons",20],["cake","Cake",1],["candles","Candles",1]]) await add("birthday-party", id, n, q, "Other");
for (const [id,n,q] of [["paper-towels","Paper towels",1],["coffee","Coffee beans 2.5 lb",1],["dog-food","Dog food 40 lb",1]]) await add("costco-run", id, n, q, "Other");
const pantry = [["milk-1","Whole milk",1,"items","Fridge","2026-11-29"],["eggs-1","Eggs",8,"items","Fridge","2026-12-06"],["cheddar-1","Sharp cheddar",1,"items","Fridge","2026-12-20"],["spinach-1","Baby spinach",1,"bags","Fridge","2026-12-02"],["chicken-1","Chicken thighs",2,"lbs","Freezer","2027-02-10"],["peas-1","Frozen peas",1,"bags","Freezer","2027-05-01"],["pasta-1","Penne pasta",3,"items","Pantry","2028-01-01"],["beans-1","Black beans",4,"cans","Pantry","2028-06-01"],["flour-1","All-purpose flour",5,"lbs","Pantry",null],["cereal-1","Oat cereal",1,"items","Pantry","2026-12-04"]];
for (const [id,n,q,u,l,e] of pantry) await h.collection("pantry-inventory").doc(id).set({ name: n, quantity: q, unit: u, location: l, ...(e ? { expiryDate: e } : {}) });


await h.collection("pets").doc("sir-whiskers").set({ name: "Sir Whiskerton the Third", type: "Cat", photoUrl: "/favicon.ico", foodSchedule: "Half a can, three times a day" });
await h.collection("pets").doc("nemo").set({ name: "Nemo", type: "Fish", photoUrl: "/favicon.ico", foodSchedule: "A pinch of flakes" });

console.log('perf base seeded');
process.exit(0);
