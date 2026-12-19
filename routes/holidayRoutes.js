const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const { authorizeRoles } = require("../middleware/roleMiddleware");

const {
  addHoliday,
  getAllHolidays,
  getCurrentMonthFestivalHolidays,
  updateHoliday, 
  deleteHoliday, 
} = require("../controllers/holidayController");

router.use(protect);

router.post("/create", authorizeRoles("admin", "hr"), addHoliday);
router.get("/all", getAllHolidays); 
router.get(
  "/current-month",
  getCurrentMonthFestivalHolidays
);
router.put("/update/:id", authorizeRoles("admin", "hr"), updateHoliday);
router.delete("/delete/:id", authorizeRoles("admin", "hr"), deleteHoliday);

module.exports = router; 