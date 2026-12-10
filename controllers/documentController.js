const Document = require("../models/Document");
const { getEmployeeIdentityIds, hasAnyRole } = require("../utils/employeeScope");
const { parsePagination, paginationMetadata } = require("../utils/pagination");

const privilegedDocumentRoles = ["admin", "hr", "super admin"];

const getDocumentScope = async (req) => {
  if (hasAnyRole(req.user, privilegedDocumentRoles)) return null;
  return getEmployeeIdentityIds(req.user);
};

// Upload Document
exports.uploadDocument = async (req, res) => {
  try {
    const { 
      title,
      description,
      documentType,
      referenceId,
    } = req.body;

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "File is required",
      });
    }

    const employeeScope = await getDocumentScope(req);
    if (employeeScope) {
      if (documentType !== "employee" || !employeeScope.includes(String(referenceId))) {
        return res.status(403).json({
          success: false,
          message: "You can only upload documents for your own employee record",
        });
      }
    }

    const doc = await Document.create({
      title,
      description,
      documentType,
      referenceId,
      fileName: req.file.originalname,
      fileUrl: req.file.path,
      fileType: req.file.mimetype,
      uploadedBy: req.user?._id || req.user?.id,
    });

    res.status(201).json({
      success: true,
      message: "Document uploaded successfully",
      data: doc,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// Get All Documents
exports.getAllDocuments = async (req, res) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    const employeeScope = await getDocumentScope(req);
    const filter = employeeScope
      ? { documentType: "employee", referenceId: { $in: employeeScope } }
      : {};
    const [docs, total] = await Promise.all([
      Document.find(filter)
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit),
      Document.countDocuments(filter),
    ]);

    res.status(200).json({
      success: true,
      data: docs,
      pagination: paginationMetadata(pagination, total),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// Get By Type (employee/student/company/project)
exports.getByType = async (req, res) => {
  try {
    const { type } = req.params;

    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ success: false, message: pagination.error });
    }

    const employeeScope = await getDocumentScope(req);
    const filter = { documentType: type };
    if (employeeScope) {
      if (type !== "employee") {
        return res.status(200).json({
          success: true,
          data: [],
          pagination: paginationMetadata(pagination, 0),
        });
      }
      filter.referenceId = { $in: employeeScope };
    }
    const [docs, total] = await Promise.all([
      Document.find(filter)
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit),
      Document.countDocuments(filter),
    ]);

    res.status(200).json({
      success: true,
      data: docs,
      pagination: paginationMetadata(pagination, total),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// Delete Document
exports.deleteDocument = async (req, res) => {
  try {
    const { id } = req.params;

    const employeeScope = await getDocumentScope(req);
    const filter = employeeScope
      ? { _id: id, documentType: "employee", referenceId: { $in: employeeScope } }
      : { _id: id };
    const deletedDocument = await Document.findOneAndDelete(filter);
    if (!deletedDocument) {
      return res.status(404).json({
        success: false,
        message: "Document not found",
      });
    }

    res.json({
      success: true,
      message: "Document deleted",
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};