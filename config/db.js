import mongoose from 'mongoose';

const connectDB = async () => {
  const mongoUri =
    process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/suzen_chemicals_invoice';

  try {
    const conn = await mongoose.connect(mongoUri);
    console.log(`MongoDB connected: ${conn.connection.host}`);
  } catch (error) {
    console.error(`MongoDB connection error: ${error.message}`);
    process.exit(1);
  }
};

export default connectDB;
