const service = require('../services/employee.service');
const employeeDeletion = require('../services/employeeDeletion.service');

const send = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

exports.create = send(async (req, res) => {
  const result = await service.createEmployee(req.body, req.user._id);
  res.status(201).json({ success: true, data: result });
});

exports.list = send(async (req, res) => {
  const { companyId, ...query } = req.query;
  const result = await service.listEmployees(companyId, query);
  res.json({ success: true, data: result });
});

exports.get = send(async (req, res) => {
  // getEmployeeDocument will throw 404 if not found
  const emp = await service.getEmployeeDocument(req.params.id);
  res.json({ success: true, data: service.shape(emp, true) });
});

exports.update = send(async (req, res) => {
  // getEmployeeDocument will throw 404 if not found
  const emp = await service.getEmployeeDocument(req.params.id);
  const result = await service.updateEmployee(emp, req.body);
  res.json({ success: true, data: result });
});

exports.deletionImpact = async (req, res) => {
  try {
    const result = await employeeDeletion.getDeletionImpact(req);
    return res.json(result);
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Unable to calculate deletion impact',
      blockingReasons: error.blockingReasons || error.errors || []
    });
  }
};

exports.resolveForDeletion = async (req, res) => {
  try {
    const result = await employeeDeletion.resolveEmployeeForDeletion(req);
    return res.json(result);
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Unable to resolve employee name',
      errorCode: error.errorCode
    });
  }
};

exports.permanentDelete = async (req, res) => {
  try {
    const result = await employeeDeletion.deleteEmployeePermanently(req);
    return res.status(200).json({
      success: true,
      message: 'Employee permanently deleted successfully',
      data: {
        employeeId: result.employeeId,
        deleted: true,
        operationId: result.operationId
      }
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Employee deletion failed',
      errorCode: error.errorCode,
      blockingReasons: error.blockingReasons || error.errors || []
    });
  }
};
