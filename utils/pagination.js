const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const parsePagination = (query = {}) => {
  const page = query.page === undefined ? DEFAULT_PAGE : Number(query.page);
  const limit = query.limit === undefined ? DEFAULT_LIMIT : Number(query.limit);

  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    return { error: "page and limit must be positive integers" };
  }

  const boundedLimit = Math.min(limit, MAX_LIMIT);
  const skip = (page - 1) * boundedLimit;
  if (!Number.isSafeInteger(skip)) {
    return { error: "page is too large" };
  }

  return {
    page,
    limit: boundedLimit,
    skip,
  };
};

const paginationMetadata = ({ page, limit }, total) => ({
  page,
  limit,
  total,
  pages: Math.ceil(total / limit),
});

module.exports = { parsePagination, paginationMetadata };
