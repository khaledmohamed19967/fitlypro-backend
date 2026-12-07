import mongoose from 'mongoose';

// Indexes and collections are installed by an explicit operator migration,
// never as a side effect of connecting an application process.
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

export const DATABASE_CONNECTION_OPTIONS = Object.freeze({
    autoIndex: false,
    autoCreate: false,
});

const connectDatabase = async () => {
    try {
        if (mongoose.connection.readyState === 1) {
            return mongoose.connection;
        }

        const conn = await mongoose.connect(process.env.APP_DB_URL, DATABASE_CONNECTION_OPTIONS);

        console.log(`✅ MongoDB Connected: ${conn.connection.host}`);

        return conn;
    } catch (error) {
        console.error('❌ Database connection failed:', error.message);
        throw error;
    }
};

export default connectDatabase;
