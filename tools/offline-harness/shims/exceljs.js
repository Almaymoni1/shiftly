const unavailable = () => { throw new Error('ExcelJS is not installed in this sandbox'); };
export default { Workbook: unavailable, stream: { xlsx: { WorkbookReader: unavailable } } };
