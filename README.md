# STADVDB Transaction Management

## Demo Guide (~6–8 min)

### Setup
1. Open `https://stadvdb-knky.onrender.com` in **two side-by-side browser tabs** (**Tab 1** and **Tab 2**).
2. Confirm all 3 nodes (`hera`, `artemis`, `athena`) show `ONLINE`, fragment completeness shows `COMPLETE MATCH` (`Node 2 + Node 3 == Node 1`), and point out the `Isolation: REPEATABLE READ (Default)` badge.

### Part 1 — Distributed DB & Horizontal Fragmentation (Tab 1)
1. Click **Sample UNION (N2 + N3)** to show non-overlapping horizontal fragments (`orderId <= 500000` on Node 2, `orderId > 500000` on Node 3).
2. In **Section 1**, set `orderId = 100`, `productId = 3835`, `Target Node = Auto (Node 1 -> Fragment Failover)`, `Sleep / Hold (s) = 0`, and click **Fetch OrderItems** to show reads served by **Node 1 (Central)** first.

### Part 2 — Concurrency Control (Cases 1–3) (Tab 1 + Tab 2)
*Uses item `(100, 3835)`.*

1. **Case 1 (Concurrent Reads):**
   - **Tab 1 (Section 1):** `orderId = 100`, `productId = 3835`, `Target Node = Node 1 Only (hera)`, `Sleep / Hold (s) = 5` → click **Fetch OrderItems**.
   - **Immediately in Tab 2 (Section 1):** `orderId = 100`, `productId = 3835`, `Target Node = Node 2 Only (artemis)`, `Sleep / Hold (s) = 0` → click **Fetch OrderItems**.
   - *Result:* Both return quantity `7` with overlapping `START` / `COMMIT` timestamps.
2. **Case 2 (Concurrent Write + Read):**
   - **Tab 1 (Section 2):** `orderId = 100`, `productId = 3835`, `quantity = 10`, `Target Node = Node 1 Only (hera)`, `Sleep / Hold (s) = 5` → click **Update Quantity**.
   - **Immediately in Tab 2 (Section 1):** `orderId = 100`, `productId = 3835`, `Target Node = Node 2 Only (artemis)`, `Sleep / Hold (s) = 0` → click **Fetch OrderItems**.
   - *Result:* Tab 2 reads the old value (`7`), and after commit Node 1 (`10`) and Node 2 (`7`) diverge.
3. **Case 3 (Concurrent Writes):**
   - **Tab 1 (Section 2):** `orderId = 100`, `productId = 3835`, `quantity = 12`, `Target Node = Node 1 Only (hera)`, `Sleep / Hold (s) = 5` → click **Update Quantity**.
   - **Immediately in Tab 2 (Section 2):** `orderId = 100`, `productId = 3835`, `quantity = 13`, `Target Node = Node 2 Only (artemis)`, `Sleep / Hold (s) = 0` → click **Update Quantity**.
   - *Result:* Both commit without blocking and hold different quantities (`12` vs `13`).
4. **Re-sync `(100, 3835)`:**
   - **Tab 1 (Section 2):** `orderId = 100`, `productId = 3835`, `quantity = 7`, `Target Node = Auto (Node 1 + Fragment Replicated)`, `Sleep / Hold (s) = 0` → click **Update Quantity** to restore both nodes to `7`.

### Part 3 — Global Failure & Recovery (Cases 1–4) (Tab 1)
*Uses dummy item `(499999, 901)`.*

1. **Case 1 (Central Node 1 Failure):**
   - Click **Simulate Offline** on **Node 1**.
   - In **Section 2**, set `orderId = 499999`, `productId = 901`, `quantity = 11`, `Target Node = Auto (Node 1 + Fragment Replicated)`, `Sleep / Hold (s) = 0` → click **Insert Record**.
   - *Result:* Shows `node2: COMMITTED`, `node1: PENDING locally queued`, and a `PENDING` entry in **Section 3 (Recovery Audit Trail)**. *(Optional: fetch `orderId = 499999` with `Auto` to show read failover to Node 2.)*
2. **Case 2 (Central Node 1 Recovery):**
   - Click **Bring Online & Recover** on **Node 1**.
   - *Result:* Shows `Recovery COMPLETE`, log status transitioning `PENDING` → `COMPLETED`, and `COMPLETE MATCH` restored.
3. **Case 3 (Fragment Node 2 Failure):**
   - Click **Simulate Offline** on **Node 2**.
   - In **Section 2**, set `orderId = 499999`, `productId = 901`, `quantity = 25`, `Target Node = Auto (Node 1 + Fragment Replicated)`, `Sleep / Hold (s) = 0` → click **Update Quantity**.
   - *Result:* Shows `node1: COMMITTED`, `node2: PENDING locally queued`, and the `PENDING` log on `node1`.
4. **Case 4 (Fragment Node 2 Recovery):**
   - Click **Bring Online & Recover** on **Node 2**.
   - *Result:* Shows `Recovery COMPLETE` and log marked `COMPLETED`. Verify in **Section 1** with `orderId = 499999`, `productId = 901`, `Target Node = Node 2 Only (artemis)` → returns `quantity = 25`.
5. **Cleanup:**
   - With all nodes `ONLINE` and `Target Node = Auto (Node 1 + Fragment Replicated)`, click **Delete Record** for `(499999, 901)` to leave the database clean.

---

How to Run Website:
1. npm install
2. npm start

### Live Website Link: https://stadvdb-knky.onrender.com
